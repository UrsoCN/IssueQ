import type { IssueQDatabase } from "./db.js";

interface SchemaCache { version: number; tables: Set<string>; columns: Map<string, Set<string>> }
const schemas = new WeakMap<IssueQDatabase, SchemaCache>();

/** schema_version follows peer DDL and the current transaction's schema snapshot. */
function currentSchema(db: IssueQDatabase): SchemaCache {
  const version = db.pragma("schema_version", { simple: true }) as number;
  let cache = schemas.get(db);
  if (!cache || cache.version !== version) {
    cache = { version, tables: new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(row => row.name)), columns: new Map() };
    if (!db.inTransaction) schemas.set(db, cache); // A rolled-back DDL version may be reused for a different schema.
  }
  return cache;
}

export function hasDatabaseTable(db: IssueQDatabase, table: string): boolean {
  return currentSchema(db).tables.has(table);
}

export function hasDatabaseColumn(db: IssueQDatabase, table: string, column: string): boolean {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) throw new Error("Invalid schema identifier");
  const schema = currentSchema(db);
  let columns = schema.columns.get(table);
  if (!columns) {
    columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name));
    if (!db.inTransaction) schema.columns.set(table, columns);
  }
  return columns.has(column);
}
