import { Buffer } from "node:buffer";
import { open, readFile } from "node:fs/promises";

import { writeFileAtomic } from "./atomic-write.mjs";

async function readBoundedText(filePath, maxBytes) {
  let handle;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (info.isFile() && info.size > maxBytes) {
      throw new Error(`${filePath} exceeds maximum size of ${maxBytes} bytes`);
    }
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, maxBytes + 1);
    while (total <= maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes + 1 - total);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxBytes) {
      throw new Error(`${filePath} exceeds maximum size of ${maxBytes} bytes`);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function readJsonIfExists(filePath, { maxBytes } = {}) {
  try {
    const text = typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
      ? await readBoundedText(filePath, maxBytes)
      : await readFile(filePath, "utf8");
    return JSON.parse(text);
  } catch (error) {
    if (error.code === "ENOENT") {
      return {};
    }
    if (error instanceof SyntaxError) {
      throw new Error(`${filePath} is not valid JSON`);
    }
    throw error;
  }
}

export function writeJson(filePath, value, { mode, gid } = {}) {
  return writeFileAtomic(
    filePath,
    `${JSON.stringify(value, null, 2)}\n`,
    { mode, gid },
  );
}
