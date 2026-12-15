/**
 * Shared pieces of the zero-dependency SQLite access used by the VS Code
 * state DB and the Copilot app DB: node:sqlite when this Node has it, and
 * SQL text literals that are safe for the sqlite3-CLI fallback too.
 */

let NodeSqlite = null;
let nodeSqliteChecked = false;

/** node:sqlite's DatabaseSync, or null when this Node doesn't ship it. */
export async function loadNodeSqlite() {
  if (nodeSqliteChecked) {
    return NodeSqlite;
  }
  nodeSqliteChecked = true;
  try {
    // The ExperimentalWarning from this import is filtered by the handler in
    // bin/nexus.mjs. Suppressing it here would not work: `process.emitWarning`
    // defers to `process.nextTick`, after any local window has closed.
    const mod = await import("node:sqlite");
    NodeSqlite = mod.DatabaseSync;
  } catch {
    NodeSqlite = null;
  }
  return NodeSqlite;
}

/**
 * A JS string as a SQL text literal, single quotes doubled. A value with a
 * control character (newline, NUL) becomes a hex blob cast to TEXT, so it
 * cannot end the literal or start a new line for the sqlite3 shell.
 * @param {unknown} s
 */
export function sqlText(s) {
  const text = String(s);
  if (!/[\u0000-\u001f\u007f]/.test(text)) return `'${text.replace(/'/g, "''")}'`;
  return `CAST(X'${Buffer.from(text, "utf8").toString("hex")}' AS TEXT)`;
}
