import type { EventRecord, EventType } from "@issueq/protocol";
import type { IssueQDatabase } from "./db.js";

export interface AppendEventInput {
  type: EventType;
  entityType: string;
  entityId: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
}

interface EventRow {
  seq: number;
  type: EventType;
  entity_type: string;
  entity_id: string;
  payload_json: string;
  created_at: string;
}

function rowToEvent(row: EventRow): EventRecord {
  return {
    seq: row.seq,
    type: row.type,
    entityType: row.entity_type,
    entityId: row.entity_id,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

export class EventStore {
  private readonly listeners = new Set<() => void>();
  private notificationPending = false;
  constructor(private readonly db: IssueQDatabase) {}

  /** A coalesced hint after synchronous transactions unwind, never a commit receipt.
   * Observers must reread committed rows; rollback and peer writes require rechecking. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(): void {
    if (!this.listeners.size || this.notificationPending) return;
    this.notificationPending = true;
    queueMicrotask(() => {
      this.notificationPending = false;
      for (const listener of [...this.listeners]) {
        try { listener(); } catch { /* Observer failures cannot alter the committed mutation. */ }
      }
    });
  }

  append(input: AppendEventInput): EventRecord {
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(input.payload ?? {});

    if (input.idempotencyKey) {
      const existing = this.db
        .prepare(
          "SELECT seq, type, entity_type, entity_id, payload_json, created_at FROM events WHERE idempotency_key = ?",
        )
        .get(input.idempotencyKey) as EventRow | undefined;
      if (existing) {
        return rowToEvent(existing);
      }
    }

    const info = this.db
      .prepare(
        `INSERT INTO events (type, entity_type, entity_id, payload_json, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.type,
        input.entityType,
        input.entityId,
        payloadJson,
        input.idempotencyKey ?? null,
        now,
      );

    this.notify();
    return {
      seq: Number(info.lastInsertRowid),
      type: input.type,
      entityType: input.entityType,
      entityId: input.entityId,
      payload: input.payload ?? {},
      createdAt: now,
    };
  }

  getLatestSeq(): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events")
      .get() as { max_seq: number };
    return row.max_seq;
  }

  /** Read an immutable high-water interval; filtered pages never skip later matches. */
  readMatching(options: { since: number; limit: number; types?: readonly EventType[]; entityType?: string; entityId?: string }): { events: EventRecord[]; lastSeq: number } {
    const highWater = this.getLatestSeq();
    const conditions = ["seq > ?", "seq <= ?"];
    const values: Array<string | number> = [options.since, highWater];
    if (options.types?.length) { conditions.push(`type IN (${options.types.map(() => "?").join(",")})`); values.push(...options.types); }
    if (options.entityType !== undefined) { conditions.push("entity_type = ?"); values.push(options.entityType); }
    if (options.entityId !== undefined) { conditions.push("entity_id = ?"); values.push(options.entityId); }
    const rows = this.db.prepare(`SELECT seq, type, entity_type, entity_id, payload_json, created_at FROM events WHERE ${conditions.join(" AND ")} ORDER BY seq ASC LIMIT ?`)
      .all(...values, options.limit) as EventRow[];
    return { events: rows.map(rowToEvent), lastSeq: rows.length === options.limit ? rows[rows.length - 1]!.seq : Math.max(options.since, highWater) };
  }

  getCursor(cursorName: string): number {
    const row = this.db
      .prepare("SELECT last_seq FROM event_cursors WHERE cursor_name = ?")
      .get(cursorName) as { last_seq: number } | undefined;
    return row?.last_seq ?? 0;
  }

  setCursor(cursorName: string, seq: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO event_cursors (cursor_name, last_seq, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cursor_name) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at`,
      )
      .run(cursorName, seq, now);
  }

  readSince(options: {
    since?: number;
    cursor?: string;
    limit?: number;
    advanceCursor?: boolean;
  }): { events: EventRecord[]; lastSeq: number; cursor: string | null } {
    const limit = options.limit ?? 50;
    const cursorName = options.cursor ?? null;
    const startSeq =
      options.since !== undefined
        ? options.since
        : cursorName
          ? this.getCursor(cursorName)
          : 0;

    const rows = this.db
      .prepare(
        `SELECT seq, type, entity_type, entity_id, payload_json, created_at
         FROM events
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(startSeq, limit) as EventRow[];

    const events = rows.map(rowToEvent);
    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : startSeq;

    if (cursorName && (options.advanceCursor ?? true) && lastSeq > startSeq) {
      this.setCursor(cursorName, lastSeq);
    }

    return {
      events,
      lastSeq,
      cursor: cursorName,
    };
  }
}
