import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import crypto from "node:crypto";
import { DependencyChecker, IssueQService } from "@issueq/core";
import { hasDatabaseColumn, hasDatabaseTable } from "../src/schema-cache.js";
import { SnapshotManifestSchema } from "@issueq/protocol";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
describe("snapshot hot paths", () => {
  it("validates creation once and keeps returned manifests independent of persisted bytes", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-snapshot-hotpath-"));
    const parse = vi.spyOn(SnapshotManifestSchema, "parse");
    try {
      const snapshot = service.createSnapshot({ gitCommit: "1".repeat(40), files: { "./src/a.ts": "a" } });
      expect(parse).not.toHaveBeenCalled();
      expect(snapshot.manifest.files).toEqual({ "src/a.ts": "a" });
      snapshot.manifest.files["src/a.ts"] = "mutated return";
      expect(service.getSnapshot(snapshot.id).manifest.files["src/a.ts"]).toBe("a");
      expect(() => service.createSnapshot({ gitCommit: "1", files: { "../outside": "a" } })).toThrow();
    } finally { parse.mockRestore(); }
  });

  it("does not read manifests for run-owned pin/release bookkeeping", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-pin-hotpath-"));
    const snapshot = service.createSnapshot({ gitCommit: "1".repeat(40), files: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`src/${i}.ts`, String(i)])) });
    service.createTask({ id: "T", title: "T" });
    const run = service.createRunRecord({ taskId: "T", role: "planner", adapter: "mock", baseSnapshotId: snapshot.id });
    const parse = vi.spyOn(SnapshotManifestSchema, "parse");
    try {
      service.pinSnapshot(snapshot.id, run.id);
      service.releaseRunSnapshot(run.id);
      expect(parse).toHaveBeenCalledTimes(1); // Public pin returns a full record once; release needs no manifest.
      parse.mockClear();
      service.acquireSnapshot(snapshot.id);
      service.releaseSnapshot(snapshot.id);
      expect(parse).toHaveBeenCalledTimes(2); // One required returned manifest per anonymous operation, no pre-read.
    } finally { parse.mockRestore(); }
  });

  it("keeps lightweight pins idempotent, protects live owners and rolls back invalid public reads", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-reference-hotpath-"));
    const snapshot = service.createSnapshot({ gitCommit: "root", files: {} });
    const runs = ["A", "B"].map(id => { service.createTask({ id, title: id }); return service.createRunRecord({ taskId: id, role: "planner", adapter: "mock", baseSnapshotId: snapshot.id }); });
    const parse = vi.spyOn(SnapshotManifestSchema, "parse");
    try {
      for (const run of runs) {
        expect(service.pinSnapshotReference(snapshot.id, run.id)).not.toHaveProperty("manifest");
        service.pinSnapshotReference(snapshot.id, run.id);
      }
      service.releaseRunSnapshot(runs[0]!.id); service.releaseRunSnapshot(runs[0]!.id);
      expect(parse).not.toHaveBeenCalled();
      expect(service.releaseSnapshot(snapshot.id).refCount).toBe(1);
      expect(() => service.pinSnapshotReference(snapshot.id, runs[0]!.id)).toThrow("reacquire");
      expect(() => service.acquireSnapshot("missing")).toThrow("Snapshot not found");
      expect(() => service.releaseSnapshot("missing")).toThrow("Snapshot not found");
      service.releaseRunSnapshot(runs[1]!.id);
      service.transitionRun(runs[1]!.id, "CANCELLED");
      expect(() => service.pinSnapshotReference(snapshot.id, runs[1]!.id)).toThrow("active run");
      service.db.prepare("UPDATE snapshots SET manifest_json = '{}' WHERE id = ?").run(snapshot.id);
      expect(service.getSnapshot(snapshot.id).manifest.files).toEqual({});
      service.db.prepare("UPDATE snapshots SET manifest_json = 'invalid' WHERE id = ?").run(snapshot.id);
      expect(() => service.acquireSnapshot(snapshot.id)).toThrow();
      expect((service.db.prepare("SELECT ref_count FROM snapshots WHERE id = ?").get(snapshot.id) as { ref_count: number }).ref_count).toBe(0);
    } finally { parse.mockRestore(); }
  });
});

describe("scheduling hot paths and cache freshness", () => {
  it("skips graph loading when there are no execution results to reconcile", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-empty-reconcile-"));
    service.createTask({ id: "T", title: "T" });
    const prepare = vi.spyOn(service.db, "prepare");
    try {
      service.reconcileResultValidity();
      expect(prepare.mock.calls.some(([sql]) => /FROM task_dependencies|FROM artifact_heads/.test(sql))).toBe(false);
    } finally { prepare.mockRestore(); }
  });

  it("preloads graph tables once per reconciliation and sees writes from another connection", () => {
    const repo = scope.tempDir("issueq-reconcile-hotpath-");
    const { service } = scope.initWorkspace(repo);
    for (let i = 0; i < 40; i++) {
      service.createTask({ id: `U${i}`, title: `U${i}` });
      service.createTask({ id: `D${i}`, title: `D${i}` });
      service.updateTask({ taskId: `U${i}`, headCommit: `u${i}` });
      service.addTaskDependency({ taskId: `D${i}`, dependsOnTaskId: `U${i}` });
      const run = service.createRunRecord({ taskId: `D${i}`, role: "coding", adapter: "mock" });
      service.bindRunInput(run.id, "root");
      service.db.prepare("UPDATE agent_runs SET status = 'COMPLETED' WHERE id = ?").run(run.id);
      service.db.prepare("UPDATE tasks SET head_commit = ?, result_run_id = ?, status = 'QA_PENDING' WHERE id = ?").run(`d${i}`, run.id, `D${i}`);
    }
    const prepare = vi.spyOn(service.db, "prepare");
    try {
      service.reconcileResultValidity();
      const queries = prepare.mock.calls.map(([sql]) => sql);
      expect(queries.filter(sql => /SELECT \* FROM tasks(?:$|\s)/.test(sql))).toHaveLength(1);
      expect(queries.filter(sql => /FROM task_dependencies WHERE dep_stage = 'action'/.test(sql))).toHaveLength(1);
      expect(queries.filter(sql => /FROM artifact_heads h JOIN/.test(sql))).toHaveLength(1);
    } finally { prepare.mockRestore(); }
    const peer = IssueQService.open(repo); scope.defer(() => peer.close());
    peer.db.prepare("UPDATE tasks SET head_commit = 'new' WHERE id = 'U0'").run();
    service.reconcileResultValidity();
    expect(service.getTask("D0")).toMatchObject({ status: "BLOCKED", result: { valid: false } });
    expect(service.getTask("D1").result?.valid).toBe(true);
  });

  it("skips unchanged sample write transactions without hiding peer writes or rolled-back samples", () => {
    const repo = scope.tempDir("issueq-sample-hotpath-"); const { service } = scope.initWorkspace(repo);
    const decision = service.speculation.decide();
    service.metrics.sampleResources({ worktrees: 1 }); service.speculation.record(decision);
    const transaction = vi.spyOn(service.db, "transaction");
    try {
      service.metrics.sampleResources({ worktrees: 1 }); service.speculation.record(decision);
      expect(transaction).not.toHaveBeenCalled();
    } finally { transaction.mockRestore(); }
    const peer = IssueQService.open(repo); scope.defer(() => peer.close());
    peer.metrics.sampleResources({ worktrees: 2 }); peer.speculation.record({ ...decision, configuredBudget: 9 });
    service.metrics.sampleResources({ worktrees: 1 }); service.speculation.record(decision);
    expect(() => service.db.transaction(() => {
      service.metrics.sampleResources({ worktrees: 3 }); service.speculation.record({ ...decision, configuredBudget: 7 });
      throw new Error("rollback");
    })()).toThrow("rollback");
    service.metrics.sampleResources({ worktrees: 3 }); service.speculation.record({ ...decision, configuredBudget: 7 });
    const events = service.readEvents({ limit: 500, advanceCursor: false }).events;
    expect(events.filter(e => e.type === "RESOURCE_USAGE_SAMPLED").map(e => e.payload["worktrees"])).toEqual([1, 2, 1, 3]);
    expect(events.filter(e => e.type === "SPECULATION_POLICY_DECIDED").at(-1)?.payload["configuredBudget"]).toBe(7);
  });

  it("caches config parsing but preserves hot/cold settings, replacement and caller independence", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-config-hotpath-"));
    const read = vi.spyOn(fs, "readFileSync");
    let baseline;
    try {
      baseline = service.readConfig(); service.setRuntimeConfig(baseline);
      for (let i = 0; i < 10; i++) service.loadConfig();
      expect(read.mock.calls.filter(([file]) => file === service.paths.configPath)).toHaveLength(1);
    } finally { read.mockRestore(); }
    const returned = service.loadConfig(); returned.defaultAdapter = "polluted"; returned.concurrency.coding = 999;
    expect(service.loadConfig().defaultAdapter).toBe(baseline.defaultAdapter);
    expect(service.loadConfig().concurrency.coding).toBe(baseline.concurrency.coding);
    const configured = { ...baseline, defaultAdapter: "shell", maxWorktrees: 17 };
    fs.writeFileSync(service.paths.configPath, JSON.stringify(configured));
    expect(service.loadConfig()).toMatchObject({ defaultAdapter: baseline.defaultAdapter, maxWorktrees: 17 });
    expect(service.getConfigStatus().restartRequired).toBe(true);
    const stat = fs.statSync(service.paths.configPath);
    fs.writeFileSync(service.paths.configPath + ".next", JSON.stringify({ ...configured, maxWorktrees: 18 }));
    fs.utimesSync(service.paths.configPath + ".next", stat.atime, stat.mtime);
    fs.renameSync(service.paths.configPath + ".next", service.paths.configPath);
    expect(service.loadConfig().maxWorktrees).toBe(18); // Same size / mtime replacement still changes inode or ctime.
    fs.writeFileSync(service.paths.configPath, "invalid"); expect(() => service.loadConfig()).toThrow("config.json");
    fs.unlinkSync(service.paths.configPath); expect(service.readConfig().maxWorktrees).toBe(baseline.maxWorktrees);
  });

  it("caches schema probes per connection and notices peer DDL", () => {
    const repo = scope.tempDir("issueq-schema-hotpath-"); const { service } = scope.initWorkspace(repo);
    const prepare = vi.spyOn(service.db, "prepare");
    try {
      for (let i = 0; i < 10; i++) new DependencyChecker(service.db);
      expect(prepare.mock.calls.filter(([sql]) => sql === "PRAGMA table_info(tasks)")).toHaveLength(1);
    } finally { prepare.mockRestore(); }
    service.integrations.list();
    const peer = IssueQService.open(repo); scope.defer(() => peer.close());
    peer.db.exec("ALTER TABLE integrations RENAME TO held_integrations");
    expect(service.integrations.list()).toEqual([]);
    peer.db.exec("ALTER TABLE held_integrations RENAME TO integrations");
    expect(service.integrations.list()).toEqual([]);
  });

  it("does not reuse schema metadata for rolled-back DDL with a reused version", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-schema-rollback-"));
    expect(hasDatabaseColumn(service.db, "tasks", "transient")).toBe(false);
    expect(() => service.db.transaction(() => {
      service.db.exec("ALTER TABLE tasks ADD COLUMN transient TEXT");
      expect(hasDatabaseColumn(service.db, "tasks", "transient")).toBe(true);
      service.db.exec("CREATE TABLE transient_table (id TEXT)"); expect(hasDatabaseTable(service.db, "transient_table")).toBe(true);
      throw new Error("rollback");
    })()).toThrow("rollback");
    service.db.exec("ALTER TABLE tasks ADD COLUMN permanent TEXT; CREATE TABLE permanent_table (id TEXT)");
    expect(hasDatabaseColumn(service.db, "tasks", "transient")).toBe(false);
    expect(hasDatabaseColumn(service.db, "tasks", "permanent")).toBe(true);
    expect(hasDatabaseTable(service.db, "transient_table")).toBe(false);
    expect(hasDatabaseTable(service.db, "permanent_table")).toBe(true);
    expect(() => hasDatabaseColumn(service.db, "tasks;DROP TABLE tasks", "id")).toThrow("identifier");
  });

  it("preserves released execution keys and includes title in specification freshness", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-input-key-"));
    for (const id of ["A", "B", "C"]) service.createTask({ id, title: id });
    service.addTaskDependency({ taskId: "C", dependsOnTaskId: "B" }); service.addTaskDependency({ taskId: "C", dependsOnTaskId: "A" });
    service.updateTask({ taskId: "A", headCommit: "a" }); service.updateTask({ taskId: "B", headCommit: "b" });
    const dependencies = [{ taskId: "A", commit: "a", resultValid: true }, { taskId: "B", commit: "b", resultValid: true }];
    const actionEdges = [{ taskId: "C", dependsOnTaskId: "A", requiredArtifactType: null }, { taskId: "C", dependsOnTaskId: "B", requiredArtifactType: null }];
    const key = crypto.createHash("sha256").update(JSON.stringify({ rootCommit: "root", dependencies, actionEdges })).digest("hex");
    expect(service.getExecutionInput("C", "root")).toEqual({ taskId: "C", rootCommit: "root", dependencies, actionEdges, inputKey: key });
    const run = service.createRunRecord({ taskId: "C", role: "coding", adapter: "mock" }); service.bindRunInput(run.id, "root");
    service.db.prepare("UPDATE agent_runs SET preparation_specification_key = ? WHERE id = ?").run(service.getTaskSpecificationKey("C"), run.id);
    expect(service.isRunInputCurrent(run.id)).toBe(true);
    service.db.prepare("UPDATE tasks SET title = 'new title' WHERE id = 'C'").run();
    service.reconcileResultValidity();
    expect(service.getRun(run.id).inputValid).toBe(false);
    expect(service.getTask("C").result?.valid).toBe(false);
  });
});
