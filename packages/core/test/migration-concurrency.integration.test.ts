import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { IssueQService, openDatabase, runMigrations } from "@issueq/core";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();

describe("migration concurrency and recovery indexes", () => {
  it("closes a newly opened connection if migration fails", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-failed-migration-"));
    const filename = path.join(service.paths.stateDir, "issueq.db");
    service.db.prepare("DELETE FROM schema_migrations WHERE version = 17").run(); // Deliberately inconsistent isolated fixture.
    service.close();
    const close = vi.spyOn(Database.prototype, "close");
    try {
      expect(() => openDatabase(filename)).toThrow(/duplicate column/i);
      expect(close.mock.calls.length).toBe(1);
      expect((close.mock.contexts[0] as Database.Database).open).toBe(false);
    } finally { close.mockRestore(); }
  });

  it("batches observed worktree owners and task refs without exposing active reused paths", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-recovery-batch-"));
    service.createTask({ id: "A", title: "A" });
    service.createTask({ id: "T-1004", title: "tail" });
    const paths = Array.from({ length: 1005 }, (_, index) => `/managed/${index}`);
    const failed = service.createRunRecord({ taskId: "A", role: "qa", adapter: "mock", worktreePath: paths[1004] });
    service.stageRunFinalization({ runId: failed.id, status: "FAILED", summary: "old" }); service.applyRunFinalization(failed.id);
    const old = service.createRunRecord({ taskId: "A", role: "qa", adapter: "mock", worktreePath: paths[501] });
    service.stageRunFinalization({ runId: old.id, status: "FAILED", summary: "old" }); service.applyRunFinalization(old.id);
    service.createRunRecord({ taskId: "A", role: "qa", adapter: "mock", worktreePath: paths[501] });
    expect(service.listTerminalWorktreeCleanupCandidates([...paths, paths[1004]!])).toEqual([{ worktreePath: paths[1004], runId: failed.id, taskId: "A" }]);
    expect(service.listTerminalWorktreeCleanupCandidates([])).toEqual([]);
    expect(service.findWorktreeOwner(paths[1004]!)).toEqual({ runId: failed.id, taskId: "A" });
    expect(service.findWorktreeOwner("/managed/missing")).toBeUndefined();
    service.db.prepare("UPDATE tasks SET head_commit = 'current' WHERE id = 'A'").run();
    expect(service.listTaskRefRecoveryHeads(Array.from({ length: 1005 }, (_, index) => `T-${index}`))).toEqual([{ taskId: "A", headCommit: "current" }, { taskId: "T-1004", headCommit: null }]);
  });

  it("tracks legacy terminal recovery as an indexed transactional delta", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-legacy-delta-"));
    service.createTask({ id: "A", title: "legacy" });
    const run = service.createRunRecord({ taskId: "A", role: "qa", adapter: "mock" });
    service.transitionRun(run.id, "FAILED");
    const prepare = vi.spyOn(service.db, "prepare");
    try {
      expect(service.listUnreconciledTerminalRuns().map(row => row.id)).toEqual([run.id]);
      expect(prepare.mock.calls.some(([sql]) => sql.includes("legacy_finalization_pending = 1"))).toBe(true);
    } finally { prepare.mockRestore(); }
    const flag = () => service.db.prepare("SELECT legacy_finalization_pending AS pending FROM agent_runs WHERE id = ?").get(run.id);
    expect(flag()).toEqual({ pending: 1 });
    service.stageRunFinalization({ runId: run.id, status: "FAILED", summary: "recovery" });
    expect(flag()).toEqual({ pending: 0 });
    expect(service.listUnreconciledTerminalRuns()).toEqual([]);
    // Bare legacy inserts and intent deletion must not hide from indexed recovery.
    service.db.prepare("DELETE FROM run_finalizations WHERE run_id = ?").run(run.id);
    expect(flag()).toEqual({ pending: 1 });
    service.db.prepare("INSERT INTO agent_runs(id,task_id,role,adapter,status,created_at,updated_at) VALUES ('bare','A','qa','mock','FAILED','old','old')").run();
    expect(service.listUnreconciledTerminalRuns().map(row => row.id)).toEqual([run.id, "bare"]);
    service.stageRunFinalization({ runId: run.id, status: "FAILED", summary: "recovery" });
    service.applyRunFinalization(run.id);
    expect(flag()).toEqual({ pending: 0 });
    service.db.prepare("UPDATE agent_runs SET status = 'FAILED' WHERE id = ?").run(run.id);
    expect(flag()).toEqual({ pending: 0 });
    service.db.prepare("DELETE FROM agent_runs WHERE id = ?").run(run.id);
    expect(service.db.pragma("foreign_key_check")).toEqual([]);
  });

  it("rechecks migrations after another connection applies a stale observed version set", () => {
    const filename = path.join(scope.tempDir("issueq-migration-race-"), "state.db");
    const first = new Database(filename);
    scope.defer(() => { first.close(); });
    first.exec(fs.readFileSync(new URL("./fixtures/schema-0.3.sql", import.meta.url), "utf8"));
    first.pragma("journal_mode = WAL");
    const second = new Database(filename);
    scope.defer(() => { second.close(); });
    const prepare = first.prepare.bind(first);
    let overlapped = false;
    const spy = vi.spyOn(first, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql === "SELECT version FROM schema_migrations") {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation(() => {
          const observed = all();
          overlapped = true;
          runMigrations(second);
          return observed;
        });
      }
      return statement;
    });
    try {
      expect(() => runMigrations(first)).not.toThrow();
      expect(overlapped).toBe(true);
      expect(first.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()).toEqual({ count: 17 });
      expect(first.pragma("foreign_key_check")).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it("uses indexes for pending finalizations, live pins, QA and JSON lookup hot paths", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-recovery-indexes-"));
    const cases = [
      ["SELECT * FROM agent_runs WHERE legacy_finalization_pending = 1 AND status IN ('COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED') AND NOT EXISTS (SELECT 1 FROM run_finalizations WHERE run_id = agent_runs.id) ORDER BY rowid", [], "idx_legacy_terminal_runs"],
      ["SELECT outcome_json FROM run_finalizations WHERE applied_at IS NULL ORDER BY created_at, run_id", [], "idx_pending_run_finalizations"],
      ["SELECT COUNT(*) FROM snapshot_pins WHERE snapshot_id = ? AND released_at IS NULL", ["S"], "idx_live_snapshot_pins"],
      ["SELECT * FROM qa_runs WHERE agent_run_id = ?", ["R"], "idx_qa_agent_run"],
      ["SELECT * FROM qa_runs WHERE status = ?", ["RUNNING"], "idx_qa_status"],
      ["SELECT * FROM snapshots WHERE kind = 'dependency_input' AND json_extract(manifest_json, '$.metadata.taskId') = ? AND json_extract(manifest_json, '$.metadata.inputKey') = ? ORDER BY rowid DESC LIMIT 1", ["T", "K"], "idx_snapshot_input_key"],
      ["SELECT 1 FROM snapshots WHERE json_extract(manifest_json, '$.metadata.runId') = ? AND kind = 'task_result'", ["R"], "idx_snapshot_result_run"],
      ["SELECT id FROM integrations WHERE json_extract(record_json, '$.build.runId') = ?", ["R"], "idx_integration_build_run"],
      ["SELECT * FROM agent_runs WHERE worktree_path = ?", ["/managed/W"], "idx_run_worktree_path"],
      ["SELECT id, head_commit FROM tasks WHERE head_commit IS NOT NULL", [], "idx_task_head_present"],
    ] as const;
    for (const [sql, args, index] of cases) {
      const plan = service.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args) as Array<{ detail: string }>;
      expect(plan.map(row => row.detail).join("\n"), sql).toContain(index);
      expect(plan.some(row => row.detail.includes("USE TEMP B-TREE")), sql).toBe(false);
    }
    expect(service.db.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()).toEqual({ count: 17 });
  });
});
