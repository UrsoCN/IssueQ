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
  constructor(private readonly db: IssueQDatabase) {}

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
