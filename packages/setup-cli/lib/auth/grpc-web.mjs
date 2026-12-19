import { Buffer } from "node:buffer";
import { FIREWORKS_GATEWAY_FETCH_TIMEOUT_MS } from "../fireworks/gateway-fetch.mjs";
import { warnInsecureUrlOverride } from "../system/url-override-warning.mjs";

/**
 * Minimal gRPC-web client for the handful of Fireworks API calls the CLI
 * makes (mint/delete an API key after browser sign-in). Hand-rolled to
 * preserve the zero-dependency posture: the messages involved are a few
 * string and sub-message fields, which is the easy corner of protobuf.
 *
 * Wire format notes:
 * - protobuf: each field is a varint tag ((field << 3) | wireType) followed
 *   by the payload; everything we send/read is wire type 2 (length-delimited).
 * - gRPC-web: each HTTP body is a sequence of frames — 1 flag byte,
 *   4-byte big-endian length, payload. Flag 0x00 is a message, 0x80 trailers.
 */

/** @param {number} n */
function varint(n) {
  const out = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}

/**
 * Encode a length-delimited protobuf field (string, bytes, or sub-message).
 * @param {number} field
 * @param {Buffer} payload
 */
export function pbField(field, payload) {
  return Buffer.concat([varint((field << 3) | 2), varint(payload.length), payload]);
}

/**
 * @param {number} field
 * @param {string} value
 */
export function pbString(field, value) {
  return pbField(field, Buffer.from(value, "utf8"));
}

/**
 * Encode a nonnegative safe integer as a protobuf varint field.
 * @param {number} field
 * @param {number} value
 */
export function pbUint(field, value) {
  return Buffer.concat([varint(field << 3), varint(value)]);
}

/**
 * Walk top-level protobuf fields in `buf` without allocating a Map or field
 * arrays. Return `false` from `onField` to stop early. Unknown wire types or
 * truncated fields throw.
 * @param {Buffer} buf
 * @param {(field: number, wireType: number, value: Buffer | number) => boolean | void} onField
 */
export function pbForEachField(buf, onField) {
  let i = 0;
  const readVarint = () => {
    let n = 0;
    let shift = 0;
    while (i < buf.length) {
      if (shift > 63) {
        throw new Error("protobuf varint too long");
      }
      const byte = buf[i];
      i += 1;
      n += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(byte & 0x80)) {
        return n;
      }
    }
    throw new Error("truncated protobuf varint");
  };
  while (i < buf.length) {
    const tag = readVarint();
    const field = tag >>> 3;
    const wireType = tag & 7;
    let value;
    if (wireType === 0) {
      value = readVarint();
    } else if (wireType === 2) {
      const length = readVarint();
      if (!Number.isSafeInteger(length) || length < 0 || i + length > buf.length) {
        throw new Error("truncated protobuf length-delimited field");
      }
      value = buf.subarray(i, i + length);
      i += length;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) {
        throw new Error("truncated protobuf fixed32 field");
      }
      value = buf.subarray(i, i + 4);
      i += 4;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) {
        throw new Error("truncated protobuf fixed64 field");
      }
      value = buf.subarray(i, i + 8);
      i += 8;
    } else {
      throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
    if (onField(field, wireType, value) === false) {
      return;
    }
  }
}

/**
 * Decode one protobuf message level into field number → payload list.
 * Length-delimited fields yield Buffers (decode nested messages by calling
 * again); varint fields yield numbers. Unknown wire types throw.
 * @param {Buffer} buf
 * @returns {Map<number, Array<Buffer|number>>}
 */
export function pbDecode(buf) {
  /** @type {Map<number, Array<Buffer|number>>} */
  const fields = new Map();
  pbForEachField(buf, (field, _wireType, value) => {
    if (!fields.has(field)) {
      fields.set(field, []);
    }
    fields.get(field).push(value);
  });
  return fields;
}

/**
 * First occurrence of a length-delimited field, as a UTF-8 string ("" if absent).
 * @param {Map<number, Array<Buffer|number>>} fields
 * @param {number} field
 */
export function pbStringAt(fields, field) {
  const value = fields.get(field)?.[0];
  return Buffer.isBuffer(value) ? value.toString("utf8") : "";
}

/**
 * @typedef {Object} GrpcWebResult
 * @property {number} status   gRPC status code (0 = OK; -1 when unparsable).
 * @property {string} detail   grpc-message (or HTTP error text) when not OK.
 * @property {Buffer|null} message  Decoded response message bytes.
 * @property {number} [serverTimeMs] Server UTC timestamp from the HTTP Date header, when present.
 */

const MAX_GRPC_WEB_RESPONSE_BYTES = 4 * 1024 * 1024;

async function readBoundedBytes(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== "function") {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error("response too large");
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("response too large");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * One unary gRPC-web call. Never throws on RPC failure — callers branch on
 * `status` (network errors do throw; callers already handle those).
 * @param {string} baseUrl  e.g. https://gateway.fireworks.ai/web/gateway.Gateway
 * @param {string} method   e.g. CreateApiKey
 * @param {Buffer} requestBytes
 * @param {string | { apiKey: string } | null} auth
 *   A string is a bearer token (session JWT / Cognito id_token). An fw_ API
 *   key must go in `x-api-key` instead — the gateway's bearer path only
 *   understands JWTs — so pass `{ apiKey }` for keys.
 *   `null`/"" sends no auth header (for unauthenticated RPCs like
 *   GetOAuthArguments).
 * @param {{ signal?: AbortSignal, timeoutMs?: number, maxResponseBytes?: number }} [options]  `timeoutMs` 0 means the default bound.
 *   `signal` aborts the request and its body read (an abort throws, like a
 *   network error).
 * @returns {Promise<GrpcWebResult>}
 */
export async function grpcWebCall(baseUrl, method, requestBytes, auth, {
  signal,
  timeoutMs = FIREWORKS_GATEWAY_FETCH_TIMEOUT_MS,
  maxResponseBytes = MAX_GRPC_WEB_RESPONSE_BYTES,
} = {}) {
  warnInsecureUrlOverride(baseUrl, "NEXUS_GATEWAY_GRPC_WEB_URL");
  const authHeader = auth == null || auth === ""
    ? {}
    : typeof auth === "string"
      ? { authorization: `bearer ${auth}` }
      : { "x-api-key": auth.apiKey };
  const header = Buffer.alloc(5);
  header.writeUInt32BE(requestBytes.length, 1);
  const response = await fetch(`${baseUrl}/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/grpc-web+proto",
      "X-Grpc-Web": "1",
      ...authHeader,
    },
    body: Buffer.concat([header, requestBytes]),
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : FIREWORKS_GATEWAY_FETCH_TIMEOUT_MS), ...(signal ? [signal] : [])]),
  });

  const body = await readBoundedBytes(response, maxResponseBytes);
  let message = null;
  let trailers = "";
  let i = 0;
  while (i + 5 <= body.length) {
    const flag = body[i];
    const length = body.readUInt32BE(i + 1);
    const payload = body.subarray(i + 5, i + 5 + length);
    if (flag & 0x80) {
      trailers = payload.toString("utf8");
    } else {
      message = payload;
    }
    i += 5 + length;
  }

  const dateHeader = response.headers.get("date");
  const serverTimeMs = dateHeader ? Date.parse(dateHeader) : NaN;
  const serverTime = Number.isFinite(serverTimeMs) ? { serverTimeMs } : {};

  const statusText = response.headers.get("grpc-status")
    ?? /grpc-status:\s*(\d+)/i.exec(trailers)?.[1]
    ?? (message !== null ? "0" : "");
  if (statusText === "") {
    return { status: -1, detail: `HTTP ${response.status}`, message: null, ...serverTime };
  }
  const detailRaw = /grpc-message:\s*([^\r\n]*)/i.exec(trailers)?.[1]
    ?? response.headers.get("grpc-message")
    ?? "";
  let detail = detailRaw;
  try {
    detail = decodeURIComponent(detailRaw);
  } catch {
    // grpc-message is percent-encoded per spec, but tolerate raw text
  }
  return { status: Number(statusText), detail, message, ...serverTime };
}
