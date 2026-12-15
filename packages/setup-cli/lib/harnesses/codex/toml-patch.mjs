import { stringify } from "smol-toml";
import { NEXUS_AUTO_MODEL_ID } from "../../fireworks/model-id.mjs";
import { patchCodexImageGenerationRaw, statements, stripCodexImageGenerationRaw } from "./feature-patch.mjs";
import { patchCodexPetRaw, stripCodexPetRaw } from "./pet-patch.mjs";
import { patchCodexUltrafastRaw, stripCodexUltrafastRaw } from "./ultrafast-patch.mjs";
import { parseToml, tomlString } from "./toml.mjs";
import { codexKeyExportLine, codexNexusKeyExport } from "./key-export.mjs";

/**
 * Surgical edits to Codex config.toml — only touches Nexus-owned keys/tables
 * so array-of-tables and other non-flat TOML is preserved.
 */

const CODEX_PROVIDER_TABLE_PATH = ["model_providers", "fireworks-ai"];
// Every table under one of these paths is Nexus-owned, sub-tables included:
// `[model_providers.fireworks-ai.http_headers]` holds the same keys `on`
// rewrites inline, so keeping it would define them twice.
const MANAGED_TABLE_PATHS = [
  CODEX_PROVIDER_TABLE_PATH,
  ["model_providers", "fireworks-azure"],
  ["profiles", "fireconnect"],
];

const ROOT_MODEL_PROVIDER_LINE = /^(?:model_provider|"model_provider"|'model_provider')\s*=.+$/;
const ROOT_MODEL_CATALOG_LINE = /^(?:model_catalog_json|"model_catalog_json"|'model_catalog_json')\s*=.+$/;
// fireconnect-owned cleanup: removes only the stale web_search = "disabled"
// override written by earlier releases so re-enabling restores defaults.
// User-set values (live, cached, …) are not fireconnect-owned and are kept.
const ROOT_WEB_SEARCH_DISABLED_LINE = /^web_search\s*=\s*["']disabled["']\s*(#.*)?$/;
const CODEX_BEARER_AUTH_LINE = /^experimental_bearer_token\s*=.+$/;
const CODEX_ENV_AUTH_LINE = /^env_key\s*=.+$/;
// `gateway_oauth = {…}` or a dotted `gateway_oauth.<field> = …` entry.
const CODEX_GATEWAY_OAUTH_LINE = /^(?:gateway_oauth|"gateway_oauth"|'gateway_oauth')\s*[=.]/;
const CODEX_GATEWAY_OAUTH_TABLE_PATH = [...CODEX_PROVIDER_TABLE_PATH, "gateway_oauth"];
// `http_headers = {…}` or a dotted `http_headers.<name> = …` entry.
const CODEX_HTTP_HEADERS_LINE = /^(?:http_headers|"http_headers"|'http_headers')\s*[=.]/;
const CODEX_HEADERS_TABLE_PATH = [...CODEX_PROVIDER_TABLE_PATH, "http_headers"];

function inlineTableLine(key, entries) {
  return `${key} = { ${Object.entries(entries)
    .map(([header, value]) => `${tomlString(header)} = ${tomlString(value)}`)
    .join(", ")} }`;
}

function httpHeadersLine(httpHeaders) {
  return inlineTableLine("http_headers", httpHeaders);
}

/**
 * With `chatgptLogin`, Codex authenticates with its own ChatGPT sign-in
 * (`requires_openai_auth = true` sends that login as Authorization, and Codex
 * ignores env_key), so the Fireworks key rides in `http_headers` instead — see
 * CODEX_CHATGPT_FIREWORKS_KEY_HEADER. No bearer token is written: Codex prefers
 * one over the ChatGPT login. With `keyExport`, Codex fetches that header's key
 * from `nexus key export` (key-export.mjs) and the config holds none.
 */
function providerAuthLines({ literal, apiKey, envKey = "FIREWORKS_API_KEY", chatgptLogin = false, keyExport = null }) {
  if (chatgptLogin) {
    return [
      "requires_openai_auth = true",
      ...(keyExport ? [codexKeyExportLine(keyExport, tomlString)] : []),
    ];
  }
  if (literal && apiKey) {
    return [
      `experimental_bearer_token = ${tomlString(apiKey)}`,
      "requires_openai_auth = false",
    ];
  }
  return [
    `env_key = ${tomlString(envKey)}`,
    "requires_openai_auth = false",
  ];
}

/**
 * The key path of a `[table]` or `[[array]]` header line, or null when the
 * line is not a header. Accepts every spelling TOML allows for the same
 * table: quoted keys, spaces around dots and brackets, a trailing comment.
 * @param {string} trimmed
 * @returns {string[] | null}
 */
function tableHeaderPath(trimmed) {
  if (!trimmed.startsWith("[")) {
    return null;
  }
  const arrayTable = trimmed.startsWith("[[");
  let rest = trimmed.slice(arrayTable ? 2 : 1);
  const path = [];
  for (;;) {
    rest = rest.trimStart();
    const match = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/.exec(rest);
    if (!match) {
      return null;
    }
    path.push(match[1] !== undefined ? unescapeBasicKey(match[1]) : (match[2] ?? match[3]));
    rest = rest.slice(match[0].length).trimStart();
    if (!rest.startsWith(".")) {
      break;
    }
    rest = rest.slice(1);
  }
  const close = arrayTable ? "]]" : "]";
  if (!rest.startsWith(close)) {
    return null;
  }
  const trailing = rest.slice(close.length).trim();
  return trailing === "" || trailing.startsWith("#") ? path : null;
}

function unescapeBasicKey(body) {
  try {
    return JSON.parse(`"${body}"`);
  } catch {
    return body;
  }
}

function pathStartsWith(path, prefix) {
  return path.length >= prefix.length && prefix.every((segment, i) => path[i] === segment);
}

function samePath(path, other) {
  return path.length === other.length && pathStartsWith(path, other);
}

function isAnyTableHeader(trimmed) {
  return tableHeaderPath(trimmed) !== null;
}

// A multiline value, including examples of table headers and auth lines in
// developer_instructions, is one assignment. Keep its interior opaque.
function statementLines(raw) {
  return statements(raw).map((part) => part.raw.replace(/\n$/, ""));
}

function ensureTrailingNewline(text) {
  if (!text) {
    return "";
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}

function rootHasMatchingLine(raw, pattern) {
  for (const line of statementLines(raw)) {
    const trimmed = line.trim();
    if (isAnyTableHeader(trimmed)) {
      break;
    }
    if (pattern.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} raw
 * @param {(args: { line: string, trimmed: string }) => "keep" | "drop" | string} onRootLine
 * @param {{ afterRootLine?: (args: { line: string, trimmed: string, out: string[] }) => void }} [hooks]
 */
function transformRootLines(raw, onRootLine, hooks = {}) {
  const lines = statementLines(raw);
  const out = [];
  let atRoot = true;

  for (const line of lines) {
    const trimmed = line.trim();
    if (atRoot) {
      const result = onRootLine({ line, trimmed });
      if (result === "drop") {
        // omit line
      } else if (result === "keep") {
        out.push(line);
      } else if (typeof result === "string") {
        out.push(result);
      } else {
        out.push(line);
      }
      hooks.afterRootLine?.({ line, trimmed, out });
    } else {
      out.push(line);
    }
    if (atRoot && isAnyTableHeader(trimmed)) {
      atRoot = false;
    }
  }

  return ensureTrailingNewline(out.join("\n"));
}

/**
 * Remove only the stale root override written by FireConnect 0.9.6.
 * @param {string} raw
 */
export function stripStaleCodexWebSearchDisabledRaw(raw) {
  if (!rootHasMatchingLine(raw, ROOT_WEB_SEARCH_DISABLED_LINE)) {
    return raw;
  }
  return transformRootLines(raw, ({ trimmed }) => (
    ROOT_WEB_SEARCH_DISABLED_LINE.test(trimmed) ? "drop" : "keep"
  ));
}

// Split complete TOML statements. A line inside developer_instructions can
// look exactly like a model setting or a table header.
// `extractInline` also returns the dropped inline or dotted definitions of
// taken tables in `tables`, as bracketed tables, so a restore can bring back
// a provider that was not written with a table header.
function routingParts(raw, { takeRoot, takeTable, dropInline = false, extractInline = false, recoverAssignment }) {
  let section = [];
  const siblings = [];
  const inline = {};
  let foundInline = false;
  let takingTable = false;
  const root = [];
  const tables = [];
  const body = [];
  for (const part of statements(raw, { recoverAssignment })) {
    const trimmed = part.raw.trim();
    if (part.header) {
      section = tableHeaderPath(trimmed) ?? null;
      takingTable = section && takeTable(section);
    }
    if (takingTable) tables.push(part.raw);
    else if (section?.length === 0 && takeRoot(part.doc.root, trimmed)) root.push(part.raw);
    else if (dropInline && !part.header && section && section.length <= 1) {
      // A formatter can express a whole provider in a single assignment
      // at root or inside [model_providers], or use one dotted key per
      // setting. Serialize only siblings sharing that exact assignment.
      const groups = section.length ? { [section[0]]: part.doc.tables } : part.doc.tables;
      const group = ["model_providers", "profiles"].find((name) =>
        Object.keys(groups[name] ?? {}).some((id) => takeTable([name, id])));
      if (!group) {
        body.push(part.raw);
        continue;
      }
      foundInline = true;
      if (extractInline) {
        for (const [id, value] of Object.entries(groups[group])) {
          // Dotted keys define one setting per statement; merge them.
          if (takeTable([group, id])) mergeTomlTable((inline[group] ??= {}), { [id]: value });
        }
      }
      if (!section.length) {
        const keep = Object.entries(groups[group]).filter(([id]) => !takeTable([group, id]));
        if (keep.length) siblings.push(stringify({ [group]: Object.fromEntries(keep) }));
      }
    } else body.push(part.raw);
  }
  const kept = body.join("");
  const extracted = Object.keys(inline).length ? stringify(inline) : "";
  return {
    root: root.join(""),
    body: siblings.length ? ensureTrailingNewline(kept) + siblings.join("\n") : kept,
    tables: extracted ? ensureTrailingNewline(tables.join("")) + ensureTrailingNewline(extracted) : tables.join(""),
    foundInline,
  };
}

function isPlainTable(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

function mergeTomlTable(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (isPlainTable(value) && isPlainTable(target[key])) mergeTomlTable(target[key], value);
    else target[key] = value;
  }
  return target;
}

function withoutAdditions(raw) {
  return stripCodexPetRaw(stripCodexImageGenerationRaw(stripCodexUltrafastRaw(raw)));
}

const isRoutingTable = (path) => MANAGED_TABLE_PATHS.some((prefix) => pathStartsWith(path, prefix));
const isRoutingSetting = (root, line) => ["profile", "model_provider", "model_catalog_json", "model"]
  .some((key) => Object.hasOwn(root, key)) || ROOT_WEB_SEARCH_DISABLED_LINE.test(line);

/**
 * Restore the settings displaced by on, keeping the user's current body.
 * The snapshot remains the byte-for-byte fast path for a clean round trip.
 * A new selection of a different provider supersedes the old selection.
 */
export function restoreCodexRoutingRaw(original, current, {
  gatewayOwned, azureOwned, catalogPath, lastWrittenModel, strippedRepair = false, backupFree = !original,
} = {}) {
  const { root, tables } = parseToml(current);
  const selected = root.model_provider;
  const switched = !strippedRepair && selected !== "fireworks-ai" && selected !== "fireworks-azure";
  const replacesGateway = tables["model_providers.fireworks-ai"] && !gatewayOwned;
  const keepSelection = switched || replacesGateway && selected === "fireworks-ai";
  // A provider-only switch leaves the previous pin in place. Keep any
  // newly chosen model, even one that happens to be a Fireworks model.
  const stalePin = switched && (root.model === NEXUS_AUTO_MODEL_ID
    || (lastWrittenModel && root.model === lastWrittenModel));
  const returning = switched && (parseToml(original).root.model_provider ?? "openai") === (selected ?? "openai");
  const managedCatalog = root.model_catalog_json === "~/.codex/fireworks-model-catalog.json"
    || (catalogPath && root.model_catalog_json === catalogPath);
  // Only legacy profiles identify the disabled search setting as ours.
  const legacyProfile = root.profile === "fireconnect" || tables["profiles.fireconnect"];
  const live = routingParts(current, {
    takeRoot: (entry) => (!keepSelection && (Object.hasOwn(entry, "model_provider") || Object.hasOwn(entry, "model")))
      || (stalePin && Object.hasOwn(entry, "model"))
      || (backupFree && (entry.profile === "fireconnect" || (legacyProfile && entry.web_search === "disabled")))
      || (managedCatalog && Object.hasOwn(entry, "model_catalog_json")),
    takeTable: (path) => (gatewayOwned && pathStartsWith(path, CODEX_PROVIDER_TABLE_PATH))
      || (azureOwned && pathStartsWith(path, ["model_providers", "fireworks-azure"]))
      || (backupFree && pathStartsWith(path, ["profiles", "fireconnect"])),
    dropInline: true,
  });
  const body = withoutAdditions(live.body);
  const kept = parseToml(body);
  if ((gatewayOwned && kept.tables["model_providers.fireworks-ai"])
    || (azureOwned && kept.tables["model_providers.fireworks-azure"])) {
    throw new Error("Could not safely remove the managed Codex provider from config.toml.");
  }
  // `on` dropped inline and dotted routing definitions too (see
  // patchFireconnectRoutingRaw), so compare and restore them the same way.
  const saved = routingParts(original, { takeRoot: isRoutingSetting, takeTable: isRoutingTable, dropInline: true });
  if (!keepSelection && !replacesGateway && body.trim() === saved.body.trim()) return original;

  // Never resurrect a displaced setting over a replacement the user supplied.
  const displaced = routingParts(original, {
    takeRoot: (entry, line) => isRoutingSetting(entry, line)
      && Object.keys(entry).every((key) => !Object.hasOwn(kept.root, key)
        && (!keepSelection || key === "web_search"
          || (returning && (key === "model_catalog_json" || (stalePin && key === "model"))))),
    takeTable: (path) => isRoutingTable(path) && !kept.tables[path.slice(0, 2).join(".")],
    dropInline: true,
    extractInline: true,
  });
  return ensureTrailingNewline(displaced.root) + ensureTrailingNewline(body.trimStart())
    + ensureTrailingNewline(displaced.tables);
}

/**
 * Whether `line`, a statement under `header`, is a single-line
 * `http_headers = { ... }` in Nexus's provider that repeats a key. That fails
 * to parse even on its own, so `statements()` may only skip it.
 * @param {string} header @param {string} line @param {{ reason?: string }} error
 */
export function isDuplicateProviderHeadersLine(header, line, error) {
  return samePath(tableHeaderPath(header) ?? [], CODEX_PROVIDER_TABLE_PATH)
    && CODEX_HTTP_HEADERS_LINE.test(line) && /=[ \t]*\{.*\}\s*(?:#.*)?$/.test(line)
    && !line.includes('"""') && !line.includes("'''")
    && error?.reason === "trying to redefine an already defined value";
}

const INLINE_STRING_PAIR = /(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*(?:"(?:[^"\\]|\\.)*"|'[^']*')/g;

/**
 * The text between an inline table's `{` and its matching `}`, skipping
 * quoted strings, so a trailing `# ... }` comment is never read as part of
 * it. "" when the table does not close.
 * @param {string} line
 */
function inlineTableBody(line) {
  const start = line.indexOf("{");
  if (start < 0) return "";
  let depth = 0;
  for (let i = start; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      for (i += 1; i < line.length && line[i] !== '"'; i += line[i] === "\\" ? 2 : 1);
    } else if (char === "'") {
      i = line.indexOf("'", i + 1);
      if (i < 0) return "";
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}" && (depth -= 1) === 0) {
      return line.slice(start + 1, i);
    } else if (char === "#") {
      return "";
    }
  }
  return "";
}

/**
 * The string headers on a line {@link isDuplicateProviderHeadersLine}
 * accepts, each `name = "value"` pair parsed as TOML on its own, the last of
 * a repeated name winning.
 * @param {string} line
 * @returns {Record<string, string>}
 */
export function duplicateProviderHeaders(line) {
  const headers = {};
  const body = inlineTableBody(line);
  for (const pair of body.match(INLINE_STRING_PAIR) ?? []) {
    try {
      Object.assign(headers, parseToml(pair).root);
    } catch {
      // Not a plain string pair: not a header Nexus writes.
    }
  }
  return headers;
}

/**
 * @param {string} raw
 * @param {{ stripRootRouting?: boolean }} [options]
 */
export function stripFireconnectRoutingRaw(raw, { stripRootRouting = false } = {}) {
  const { body } = routingParts(raw, {
    takeRoot: (entry, line) => entry.profile === "fireconnect" || (stripRootRouting && isRoutingSetting(entry, line)),
    takeTable: isRoutingTable,
    // Only tolerate that error inside a provider being removed.
    recoverAssignment: (header, line, error) => stripRootRouting
      && isDuplicateProviderHeadersLine(header, line, error),
    dropInline: true,
  });
  return ensureTrailingNewline(withoutAdditions(body).replace(/\n+$/, "\n"));
}

/**
 * @param {string} raw
 * @param {{
 *   providerId: string,
 *   baseUrl: string,
 *   modelId: string,
 *   catalogPath?: string,
 *   apiKey?: string,
 *   literalAuth?: boolean,
 *   wireApi?: string,
 *   providerName?: string,
 *   authEnvKey?: string,
 *   httpHeaders?: Record<string, string>,
 *   envHttpHeaders?: Record<string, string>,
 *   chatgptLogin?: boolean,
 *   keyExport?: { command: string, args: string[] } | null,
 *   pet?: boolean,
 *   ultrafast?: { nodePath: string, serverPath: string, configPath: string, petDir?: string, cacheFile?: string } | null,
 * }} routing `pet` selects the Fireworks terminal pet (pet-patch.mjs)
 *   unless the user already chose one. `ultrafast` adds the Ultra-fast footer
 *   (ultrafast-patch.mjs) unless the user's config rules it out.
 */
export function patchFireconnectRoutingRaw(raw, {
  providerId,
  baseUrl,
  modelId,
  catalogPath = "",
  apiKey = "",
  literalAuth = false,
  wireApi = "responses",
  providerName = "Fireworks",
  authEnvKey = "FIREWORKS_API_KEY",
  httpHeaders = {},
  envHttpHeaders = {},
  chatgptLogin = false,
  keyExport = null,
  pet = false,
  ultrafast = null,
}) {
  // Leading blank lines are the separator a previous patch wrote after the
  // routing block; keeping them would add one more on every re-`on`.
  const withFeatures = patchCodexImageGenerationRaw(
    withoutAdditions(routingParts(raw, { takeRoot: isRoutingSetting, takeTable: isRoutingTable, dropInline: true }).body)
      .replace(/^(?:[ \t]*\r?\n)+/, "").replace(/\n+$/, "\n"),
  );
  const withPet = pet ? patchCodexPetRaw(withFeatures) : withFeatures;
  const base = ultrafast ? patchCodexUltrafastRaw(withPet, ultrafast) : withPet;
  const routingBlock = [
    `model_provider = ${tomlString(providerId)}`,
    ...(catalogPath ? [`model_catalog_json = ${tomlString(catalogPath)}`] : []),
    `model = ${tomlString(modelId)}`,
  ].join("\n");
  const tablesBlock = [
    `[model_providers.${providerId}]`,
    `name = ${tomlString(providerName)}`,
    `base_url = ${tomlString(baseUrl)}`,
    `wire_api = ${tomlString(wireApi)}`,
    ...providerAuthLines({ literal: literalAuth, apiKey, envKey: authEnvKey, chatgptLogin, keyExport }),
    ...(Object.keys(httpHeaders).length ? [httpHeadersLine(httpHeaders)] : []),
    ...(Object.keys(envHttpHeaders).length
      ? [inlineTableLine("env_http_headers", envHttpHeaders)]
      : []),
  ].join("\n");

  if (!base.trim()) {
    return `${routingBlock}\n\n${tablesBlock}\n`;
  }

  const separator = base.endsWith("\n") ? "" : "\n";
  return `${routingBlock}\n\n${base}${separator}\n${tablesBlock}\n`;
}

/**
 * Insert or update root `model_catalog_json` after `model_provider` when missing.
 * @param {string} raw
 * @param {string} catalogPath
 */
export function patchCodexCatalogRefRaw(raw, catalogPath) {
  if (!catalogPath) {
    return ensureTrailingNewline(raw);
  }

  const hasCatalog = rootHasMatchingLine(raw, ROOT_MODEL_CATALOG_LINE);
  let inserted = false;

  return transformRootLines(raw, ({ trimmed }) => {
    if (hasCatalog && ROOT_MODEL_CATALOG_LINE.test(trimmed)) {
      return `model_catalog_json = ${tomlString(catalogPath)}`;
    }
    return "keep";
  }, {
    afterRootLine: ({ trimmed, out }) => {
      if (!hasCatalog && !inserted && ROOT_MODEL_PROVIDER_LINE.test(trimmed)) {
        out.push(`model_catalog_json = ${tomlString(catalogPath)}`);
        inserted = true;
      }
    },
  });
}

/**
 * @param {string} raw
 * @param {string} modelId
 */
export function patchCodexModelRaw(raw, modelId) {
  return transformRootLines(raw, ({ trimmed }) => {
    if (/^model\s*=/.test(trimmed)) {
      return `model = ${tomlString(modelId)}`;
    }
    return "keep";
  });
}

/**
 * Rewrite the gateway provider's auth. With `chatgptLogin`, the key lives in
 * `http_headers`, so that line is rewritten from `httpHeaders` as well; any
 * other spelling of it (dotted keys, a `[….http_headers]` sub-table) is
 * dropped, or the inline line would define it twice. `gateway_oauth` is
 * rewritten from `keyExport`; without one, only Nexus's own export is
 * dropped, and a user's own `gateway_oauth` is left as it is.
 * @param {string} raw
 * @param {{
 *   apiKey: string,
 *   literalAuth: boolean,
 *   chatgptLogin?: boolean,
 *   httpHeaders?: Record<string, string>,
 *   keyExport?: { command: string, args: string[] } | null,
 * }} auth
 */
export function patchCodexProviderAuthRaw(raw, {
  apiKey,
  literalAuth,
  chatgptLogin = false,
  httpHeaders = {},
  keyExport = null,
}) {
  const lines = statementLines(raw);
  const out = [];
  const hasProvider = lines.some((line) => samePath(tableHeaderPath(line.trim()) ?? [], CODEX_PROVIDER_TABLE_PATH));
  const dropHeadersTable = chatgptLogin && hasProvider;
  let ownsGatewayOauth = Boolean(keyExport);
  if (!ownsGatewayOauth) {
    try {
      ownsGatewayOauth = Boolean(codexNexusKeyExport(parseToml(raw).tables[CODEX_PROVIDER_TABLE_PATH.join(".")]));
    } catch {
      ownsGatewayOauth = false;
    }
  }
  let inProviderTable = false;
  let skippingTable = false;
  let authPatched = false;
  const authLines = () => [
    ...providerAuthLines({ literal: literalAuth, apiKey, chatgptLogin, keyExport }),
    ...(chatgptLogin && Object.keys(httpHeaders).length ? [httpHeadersLine(httpHeaders)] : []),
  ];
  if (!hasProvider) {
    const { body, foundInline } = routingParts(raw, {
      takeRoot: () => false,
      takeTable: (path) => pathStartsWith(path, CODEX_PROVIDER_TABLE_PATH),
      dropInline: true,
    });
    if (!foundInline) return raw;
    // Standalone dotted keys and inline tables have no provider header to
    // insert under. Rebuild just this provider as ordinary bracketed TOML.
    const table = { ...parseToml(raw).tables[CODEX_PROVIDER_TABLE_PATH.join(".")] };
    delete table.env_key;
    delete table.experimental_bearer_token;
    if (chatgptLogin) delete table.http_headers;
    if (ownsGatewayOauth) delete table.gateway_oauth;
    const auth = parseToml(authLines().join("\n"));
    Object.assign(table, auth.root);
    for (const key of ["http_headers", "gateway_oauth"]) {
      if (auth.tables[key]) table[key] = auth.tables[key];
    }
    return ensureTrailingNewline(body) + stringify({ model_providers: { "fireworks-ai": table } });
  }
  // Ahead of the table's trailing blank lines, so a rewrite doesn't add one.
  const insertAuthLines = () => {
    let at = out.length;
    while (at > 0 && !out[at - 1].trim()) {
      at -= 1;
    }
    out.splice(at, 0, ...authLines());
    authPatched = true;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const header = tableHeaderPath(trimmed);
    if (header) {
      if (inProviderTable && !authPatched) {
        insertAuthLines();
      }
      inProviderTable = samePath(header, CODEX_PROVIDER_TABLE_PATH);
      skippingTable = (dropHeadersTable && pathStartsWith(header, CODEX_HEADERS_TABLE_PATH))
        || (ownsGatewayOauth && pathStartsWith(header, CODEX_GATEWAY_OAUTH_TABLE_PATH));
      if (!skippingTable) {
        out.push(line);
      }
      continue;
    }
    if (skippingTable) {
      continue;
    }
    if (inProviderTable) {
      if (CODEX_BEARER_AUTH_LINE.test(trimmed)
        || CODEX_ENV_AUTH_LINE.test(trimmed)
        || /^requires_openai_auth\s*=/.test(trimmed)
        || (ownsGatewayOauth && CODEX_GATEWAY_OAUTH_LINE.test(trimmed))
        || (chatgptLogin && CODEX_HTTP_HEADERS_LINE.test(trimmed))) {
        continue;
      }
    }
    out.push(line);
  }

  if (inProviderTable && !authPatched) {
    insertAuthLines();
  }

  return ensureTrailingNewline(out.join("\n"));
}

/**
 * Repair a config an earlier key rotation broke: the gateway provider holds an
 * inline (or dotted) `http_headers` and a `[….http_headers]` sub-table at
 * once, which Codex refuses to load ("duplicate key"). The inline line is the
 * one Nexus wrote last, with the current key, so the sub-table is dropped. Any
 * other input is returned unchanged.
 * @param {string} raw
 */
export function repairDuplicateCodexHttpHeadersRaw(raw) {
  let lines;
  try {
    lines = statementLines(raw);
  } catch {
    // An incomplete statement is outside this repair. Let the caller
    // report the original parse error without rewriting the file.
    return raw;
  }
  let inProviderTable = false;
  let hasInlineHeaders = false;
  let hasHeadersTable = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const header = tableHeaderPath(trimmed);
    if (header) {
      inProviderTable = samePath(header, CODEX_PROVIDER_TABLE_PATH);
      hasHeadersTable ||= pathStartsWith(header, CODEX_HEADERS_TABLE_PATH);
    } else if (inProviderTable && CODEX_HTTP_HEADERS_LINE.test(trimmed)) {
      hasInlineHeaders = true;
    }
  }
  if (!hasInlineHeaders || !hasHeadersTable) {
    return raw;
  }

  const out = [];
  let skipping = false;
  for (const line of lines) {
    const header = tableHeaderPath(line.trim());
    if (header) {
      skipping = pathStartsWith(header, CODEX_HEADERS_TABLE_PATH);
    }
    if (!skipping) {
      out.push(line);
    }
  }
  return ensureTrailingNewline(out.join("\n"));
}
