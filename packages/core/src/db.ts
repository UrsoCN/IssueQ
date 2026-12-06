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
  {
    version: 3,
    name: "003_milestone2_snapshots_artifacts_readsets",
    sql: `
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        git_commit TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        ref_count INTEGER NOT NULL DEFAULT 0,
        gc_eligible INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_snapshots_created_at
        ON snapshots(created_at DESC);

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        snapshot_id TEXT,
        content_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'VALID',
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (snapshot_id) REFERENCES snapshots(id) ON DELETE SET NULL
      );

      CREATE INDEX IF NOT EXISTS idx_artifacts_task
        ON artifacts(task_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS read_sets (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        artifact_id TEXT,
        snapshot_id TEXT NOT NULL,
        resource_uri TEXT NOT NULL,
        resource_hash TEXT NOT NULL,
        importance TEXT NOT NULL DEFAULT 'medium',
        read_policy TEXT NOT NULL DEFAULT 'eager',
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (artifact_id) REFERENCES artifacts(id) ON DELETE SET NULL,
        FOREIGN KEY (snapshot_id) REFERENCES snapshots(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_read_sets_task
        ON read_sets(task_id);

      CREATE TABLE IF NOT EXISTS task_preparations (
        task_id TEXT PRIMARY KEY,
        base_snapshot_id TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        watched_boundaries_json TEXT NOT NULL DEFAULT '[]',
        deferred_resources_json TEXT NOT NULL DEFAULT '[]',
        assumptions_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (base_snapshot_id) REFERENCES snapshots(id) ON DELETE CASCADE
      );

      ALTER TABLE agent_runs ADD COLUMN base_snapshot_id TEXT;
    `,
  },
  {
    version: 4,
    name: "004_action_input_snapshots",
    sql: `
      ALTER TABLE snapshots ADD COLUMN kind TEXT NOT NULL DEFAULT 'repository';
      UPDATE snapshots SET kind = 'task_result'
        WHERE json_extract(manifest_json, '$.metadata.source') IN ('coding_run', 'repair_run');
      ALTER TABLE task_preparations ADD COLUMN validated_snapshot_id TEXT REFERENCES snapshots(id);
      CREATE INDEX idx_snapshot_kind_commit ON snapshots(kind, git_commit);
    `,
  },
  {
    version: 5,
    name: "005_worker_admission",
    sql: `
      ALTER TABLE agent_runs ADD COLUMN admission_key TEXT;
      ALTER TABLE agent_runs ADD COLUMN request_key TEXT;
      ALTER TABLE agent_runs ADD COLUMN request_hash TEXT;
      CREATE UNIQUE INDEX idx_active_worker_admission ON agent_runs(admission_key)
        WHERE status IN ('CREATED', 'STARTING', 'RUNNING') AND admission_key IS NOT NULL;
      CREATE UNIQUE INDEX idx_run_request_key ON agent_runs(request_key) WHERE request_key IS NOT NULL;
      CREATE UNIQUE INDEX idx_active_qa_commit ON agent_runs(task_id, base_commit)
        WHERE role = 'qa' AND status IN ('CREATED', 'STARTING', 'RUNNING') AND base_commit IS NOT NULL AND admission_key IS NOT NULL;
    `,
  },
  {
    version: 6,
    name: "006_run_owned_snapshot_pins",
    sql: `
      CREATE TABLE snapshot_pins (
        run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
        snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
        acquired_at TEXT NOT NULL,
        released_at TEXT
      );
      INSERT INTO snapshot_pins(run_id, snapshot_id, acquired_at)
        SELECT id, base_snapshot_id, created_at FROM agent_runs
        WHERE base_snapshot_id IN (SELECT id FROM snapshots) AND status IN ('CREATED', 'STARTING', 'RUNNING');
      UPDATE snapshots SET ref_count = MAX(ref_count, (SELECT COUNT(*) FROM snapshot_pins WHERE snapshot_id = snapshots.id)),
        gc_eligible = CASE WHEN EXISTS(SELECT 1 FROM snapshot_pins WHERE snapshot_id = snapshots.id) THEN 0 ELSE gc_eligible END;
    `,
  },
  {
    version: 7,
    name: "007_qa_attempt_binding",
    sql: `
      ALTER TABLE tasks ADD COLUMN current_qa_run_id TEXT REFERENCES qa_runs(id);
      ALTER TABLE qa_runs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE qa_runs ADD COLUMN reported_verdict TEXT;
      UPDATE qa_runs SET attempt = (SELECT COUNT(*) FROM qa_runs previous WHERE previous.task_id = qa_runs.task_id AND previous.rowid <= qa_runs.rowid);
      UPDATE qa_runs SET reported_verdict = status WHERE status IN ('PASSED', 'FAILED', 'INCONCLUSIVE');
      UPDATE tasks SET current_qa_run_id = (SELECT id FROM qa_runs WHERE task_id = tasks.id AND target_commit = tasks.head_commit AND phase = 'task_qa' ORDER BY rowid DESC LIMIT 1);
      CREATE UNIQUE INDEX idx_qa_task_attempt ON qa_runs(task_id, attempt);
    `,
  },
  {
    version: 8,
    name: "008_durable_run_finalizations",
    sql: `
      CREATE TABLE run_finalizations (
        run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
        outcome_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        applied_at TEXT
      );
    `,
  },

  {
    version: 9,
    name: "009_artifact_content_hash",
    sql: `ALTER TABLE artifacts ADD COLUMN content_hash TEXT;`,
  },
  {
    version: 10,
    name: "010_dependency_event_index",
    sql: `CREATE INDEX idx_events_type_seq ON events(type, seq);`,
  },
  {
    version: 11,
    name: "011_automatic_workflow",
    sql: `
      ALTER TABLE tasks ADD COLUMN automation_paused INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN repair_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN qa_infra_retries INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN next_attempt_at TEXT;
      ALTER TABLE tasks ADD COLUMN automation_blocked_reason TEXT;
      ALTER TABLE agent_runs ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE qa_runs ADD COLUMN report_json TEXT;
    `,
  },
  {
    version: 12,
    name: "012_execution_result_validity",
    sql: `
      ALTER TABLE tasks ADD COLUMN result_valid INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE tasks ADD COLUMN result_run_id TEXT REFERENCES agent_runs(id);
      ALTER TABLE tasks ADD COLUMN result_invalid_reason TEXT;
      ALTER TABLE agent_runs ADD COLUMN input_versions_json TEXT;
      ALTER TABLE agent_runs ADD COLUMN input_valid INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE completion_buffer ADD COLUMN result_valid INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 13,
    name: "013_integration_domain",
    sql: `
      CREATE TABLE integrations (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), target_ref TEXT NOT NULL,
        source_commit TEXT NOT NULL, status TEXT NOT NULL, request_key TEXT UNIQUE, request_hash TEXT NOT NULL,
        record_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX integrations_queue ON integrations(status, created_at);
      CREATE INDEX integrations_source ON integrations(task_id, target_ref, source_commit, status);
      CREATE TABLE integration_validations (
        id TEXT PRIMARY KEY, integration_id TEXT NOT NULL UNIQUE REFERENCES integrations(id),
        run_id TEXT NOT NULL UNIQUE REFERENCES agent_runs(id), candidate_key TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE TABLE integration_approvals (
        id TEXT PRIMARY KEY, integration_id TEXT NOT NULL UNIQUE REFERENCES integrations(id),
        validation_id TEXT NOT NULL REFERENCES integration_validations(id), record_json TEXT NOT NULL
      );
      CREATE TABLE integration_deliveries (
        integration_id TEXT PRIMARY KEY REFERENCES integrations(id), record_json TEXT NOT NULL
      );
    `,
  },
  {
    version: 14,
    name: "014_qa_specification_binding",
    sql: `ALTER TABLE qa_runs ADD COLUMN specification_key TEXT;`,
  },
  {
    version: 15,
    name: "015_immutable_artifact_graph",
    sql: `
      ALTER TABLE artifacts ADD COLUMN logical_key TEXT;
      ALTER TABLE artifacts ADD COLUMN version INTEGER;
      ALTER TABLE artifacts ADD COLUMN validated_snapshot_id TEXT REFERENCES snapshots(id);
      ALTER TABLE artifacts ADD COLUMN declaration_json TEXT;
      CREATE UNIQUE INDEX artifacts_logical_version ON artifacts(task_id, logical_key, version);
      CREATE TABLE artifact_heads (
        task_id TEXT NOT NULL REFERENCES tasks(id), logical_key TEXT NOT NULL,
        artifact_id TEXT NOT NULL UNIQUE REFERENCES artifacts(id), PRIMARY KEY(task_id, logical_key)
      );
      CREATE TABLE artifact_dependencies (
        artifact_id TEXT NOT NULL REFERENCES artifacts(id), depends_on_artifact_id TEXT NOT NULL REFERENCES artifacts(id),
        PRIMARY KEY(artifact_id, depends_on_artifact_id)
      );
      CREATE INDEX artifact_consumers ON artifact_dependencies(depends_on_artifact_id);
      ALTER TABLE read_sets ADD COLUMN resource_kind TEXT NOT NULL DEFAULT 'file';
      ALTER TABLE task_preparations ADD COLUMN reprepare_json TEXT;
    `,
  },
  {
    version: 16,
    name: "016_preparation_specification_and_speculation",
    sql: `
      ALTER TABLE agent_runs ADD COLUMN speculative INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_runs ADD COLUMN preparation_specification_key TEXT;
      ALTER TABLE task_preparations ADD COLUMN specification_key TEXT;
      CREATE INDEX speculative_observations ON agent_runs(speculative, status, updated_at);
    `,
  },
  {
    version: 17,
    name: "017_recovery_and_lookup_indexes",
    sql: `
      ALTER TABLE agent_runs ADD COLUMN legacy_finalization_pending INTEGER NOT NULL DEFAULT 0;
      UPDATE agent_runs SET legacy_finalization_pending = 1
        WHERE status IN ('COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED')
          AND NOT EXISTS (SELECT 1 FROM run_finalizations WHERE run_id = agent_runs.id);
      CREATE INDEX idx_legacy_terminal_runs ON agent_runs(legacy_finalization_pending) WHERE legacy_finalization_pending = 1;
      CREATE TRIGGER legacy_terminal_run_insert AFTER INSERT ON agent_runs
        WHEN NEW.status IN ('COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED')
          AND NOT EXISTS (SELECT 1 FROM run_finalizations WHERE run_id = NEW.id)
        BEGIN UPDATE agent_runs SET legacy_finalization_pending = 1 WHERE id = NEW.id; END;
      CREATE TRIGGER legacy_terminal_run_update AFTER UPDATE OF status ON agent_runs
        BEGIN UPDATE agent_runs SET legacy_finalization_pending = CASE
          WHEN NEW.status IN ('COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED')
            AND NOT EXISTS (SELECT 1 FROM run_finalizations WHERE run_id = NEW.id) THEN 1 ELSE 0 END
          WHERE id = NEW.id; END;
      CREATE TRIGGER legacy_finalization_insert AFTER INSERT ON run_finalizations
        BEGIN UPDATE agent_runs SET legacy_finalization_pending = 0 WHERE id = NEW.run_id; END;
      CREATE TRIGGER legacy_finalization_delete AFTER DELETE ON run_finalizations
        BEGIN UPDATE agent_runs SET legacy_finalization_pending = CASE
          WHEN status IN ('COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED') THEN 1 ELSE 0 END
          WHERE id = OLD.run_id; END;
      CREATE INDEX idx_pending_run_finalizations ON run_finalizations(created_at, run_id) WHERE applied_at IS NULL;
      CREATE INDEX idx_live_snapshot_pins ON snapshot_pins(snapshot_id) WHERE released_at IS NULL;
      CREATE INDEX idx_qa_agent_run ON qa_runs(agent_run_id);
      CREATE INDEX idx_qa_status ON qa_runs(status);
      CREATE INDEX idx_snapshot_input_key ON snapshots(
        json_extract(manifest_json, '$.metadata.taskId'), json_extract(manifest_json, '$.metadata.inputKey')
      ) WHERE kind = 'dependency_input';
      CREATE INDEX idx_snapshot_result_run ON snapshots(json_extract(manifest_json, '$.metadata.runId')) WHERE kind = 'task_result';
      CREATE INDEX idx_integration_build_run ON integrations(json_extract(record_json, '$.build.runId'));
      CREATE INDEX idx_run_worktree_path ON agent_runs(worktree_path);
      CREATE INDEX idx_task_head_present ON tasks(head_commit, id) WHERE head_commit IS NOT NULL;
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
  try {
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    if (!options.readonly) {
      db.pragma("journal_mode = WAL");
      runMigrations(db);
    }
    return db;
  } catch (error) { db.close(); throw error; }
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
    // The observed set is only a fast path. Another opener may have migrated while
    // this connection waited for the IMMEDIATE write lock; never repeat ALTER TABLE.
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(migration.version)) return;
    db.exec(migration.sql);
    db.prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
    ).run(migration.version, migration.name, new Date().toISOString());
  });

  for (const migration of MIGRATIONS) {
    if (!applied.has(migration.version)) {
      applyOne.immediate(migration);
    }
  }
}
