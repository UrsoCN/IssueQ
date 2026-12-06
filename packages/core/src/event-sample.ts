import type { EventStore } from "./event-store.js";
import type { IssueQDatabase } from "./db.js";

type SampleType = "RESOURCE_USAGE_SAMPLED" | "SPECULATION_POLICY_DECIDED";
const latest = new WeakMap<IssueQDatabase, Map<SampleType, { revision: string; payload: string | undefined }>>();

/** An unchanged sample must not acquire SQLite's writer lock. Recheck changes under IMMEDIATE. */
export function appendChangedSample(db: IssueQDatabase, events: EventStore, type: SampleType, entityId: string, payload: Record<string, unknown>): void {
  const serialized = JSON.stringify(payload);
  const read = (): string | undefined => (db.prepare("SELECT payload_json FROM events WHERE type = ? ORDER BY seq DESC LIMIT 1").get(type) as { payload_json: string } | undefined)?.payload_json;
  let previous: string | undefined;
  if (db.inTransaction) previous = read(); // Never memoize uncommitted state or trust a cache in a transaction.
  else {
    const revision = `${db.pragma("data_version", { simple: true })}:${(db.prepare("SELECT total_changes() AS count").get() as { count: number }).count}`;
    let cache = latest.get(db);
    if (!cache) { cache = new Map(); latest.set(db, cache); }
    const entry = cache.get(type);
    previous = entry?.revision === revision ? entry.payload : read();
    cache.set(type, { revision, payload: previous });
  }
  if (previous === serialized) return;
  db.transaction(() => {
    if (read() !== serialized) events.append({ type, entityType: "workflow", entityId, payload });
  }).immediate();
}
