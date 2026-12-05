import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "001_phase0_init",
    sql: `
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_entity
        ON events(entity_type, entity_id);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 50,
        speculative_allowed INTEGER NOT NULL DEFAULT 1,
        acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
        assigned_worktree TEXT,
        head_commit TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status
        ON tasks(status, priority DESC);

      CREATE TABLE IF NOT EXISTS task_dependencies (
        task_id TEXT NOT NULL,
        depends_on_task_id TEXT NOT NULL,
        dep_stage TEXT NOT NULL DEFAULT 'action',
        required_artifact_type TEXT,
        condition_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, depends_on_task_id, dep_stage),
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (depends_on_task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        adapter TEXT NOT NULL,
        status TEXT NOT NULL,
        worktree_path TEXT,
        base_commit TEXT,
        output_commit TEXT,
        pid INTEGER,
        lease_expires_at TEXT,
        heartbeat_at TEXT,
        exit_code INTEGER,
        log_path TEXT,
        summary TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_agent_runs_task
        ON agent_runs(task_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_agent_runs_status
        ON agent_runs(status);

      CREATE TABLE IF NOT EXISTS qa_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent_run_id TEXT,
        target_commit TEXT NOT NULL,
        phase TEXT NOT NULL DEFAULT 'task_qa',
        status TEXT NOT NULL,
        summary TEXT,
        report_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (agent_run_id) REFERENCES agent_runs(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS event_cursors (
        cursor_name TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: "002_milestone1_completion_buffer",
    sql: `
      CREATE TABLE IF NOT EXISTS completion_buffer (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        base_commit TEXT,
        output_commit TEXT NOT NULL,
        qa_status TEXT NOT NULL DEFAULT 'PENDING',
        completed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (run_id) REFERENCES agent_runs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_completion_buffer_completed_at
        ON completion_buffer(completed_at ASC);

      CREATE INDEX IF NOT EXISTS idx_completion_buffer_task
        ON completion_buffer(task_id, completed_at DESC);
    `,
  },
];

export type IssueQDatabase = Database.Database;

export function openDatabase(
  dbPath: string,
  options: { readonly?: boolean } = {},
): IssueQDatabase {
  if (!options.readonly) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, {
    readonly: options.readonly ?? false,
    fileMustExist: options.readonly ?? false,
  });
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  if (!options.readonly) {
    db.pragma("journal_mode = WAL");
    runMigrations(db);
  }
  return db;
}

export function runMigrations(db: IssueQDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db
    .prepare("SELECT version FROM schema_migrations")
    .all() as Array<{ version: number }>;
  const applied = new Set(appliedRows.map((r) => r.version));

  const applyOne = db.transaction((migration: Migration) => {
    db.exec(migration.sql);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
    ).run(migration.version, migration.name, new Date().toISOString());
  });

  for (const migration of MIGRATIONS) {
    if (!applied.has(migration.version)) {
      applyOne(migration);
    }
  }
}
