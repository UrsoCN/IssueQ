import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorktreeManager, anchorCommitRef, getHeadCommit, runGit } from "@issueq/git";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { AgentRunRecord, WorkflowStatusOutput, GcOutput } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
async function fixture(defaultAdapter = "mock") {
  const repo = await createTestGitRepo(scope, "issueq-maintenance-");
  const { service } = scope.initWorkspace(repo);
  fs.writeFileSync(service.paths.configPath, JSON.stringify({ ...service.loadConfig(), maxWorktrees: 1, retention: { worktreeMs: 0, refMs: 0 } }));
  const adapter = new ControlledAdapter();
  const adapters = new AdapterRegistry(); adapters.register(adapter);
  const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false, defaultAdapter } });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  return { service, adapter, client: DaemonClient.forRepo(repo) };
}

describe("diagnostics and maintenance", () => {
  it.each([false, true])("protects a damaged checkout and continues GC (apply=%s) without preview diagnostics", async apply => {
    const { service, client, adapter } = await fixture();
    // Increase capacity for two independent retained results.
    fs.writeFileSync(service.paths.configPath, JSON.stringify({ ...service.loadConfig(), maxWorktrees: 3 }));
    for (const id of ["BAD", "GOOD"]) service.createTask({ id, title: id });
    const bad = await client.call<AgentRunRecord>("run.spawn", { taskId: "BAD" });
    await adapter.complete("BAD");
    await waitFor(() => client.call<WorkflowStatusOutput>("workflow.status"), status => status.scoreboard.totalActiveRuns === 0);
    const good = await client.call<AgentRunRecord>("run.spawn", { taskId: "GOOD" });
    await adapter.complete("GOOD");
    await waitFor(() => client.call<WorkflowStatusOutput>("workflow.status"), status => status.scoreboard.totalActiveRuns === 0);
    fs.writeFileSync(path.join(bad.worktreePath!, ".git"), "gitdir: /missing/issueq-corrupt-gitdir\n");
    const seq = service.events.getLatestSeq();
    const result = await client.call<GcOutput>("gc", { apply });
    expect(result.protected).toContainEqual(expect.objectContaining({ target: bad.worktreePath, reason: "git_status_unavailable" }));
    expect(result.errors).toContainEqual(expect.objectContaining({ target: bad.worktreePath, message: expect.any(String) }));
    expect(result.candidates).toContainEqual(expect.objectContaining({ target: good.worktreePath }));
    expect(fs.existsSync(bad.worktreePath!)).toBe(true);
    expect(fs.existsSync(good.worktreePath!)).toBe(!apply);
    if (!apply) expect(service.events.getLatestSeq()).toBe(seq);
  });

  it("protects artifact symlinks and commits made after captured completion", async () => {
    const { service, client, adapter } = await fixture(); service.createTask({ id: "A", title: "A" });
    const run = await client.call<AgentRunRecord>("run.spawn", { taskId: "A" });
    const external = path.join(scope.tempDir("issueq-artifact-target-"), "plan.md"); fs.writeFileSync(external, "plan");
    const link = path.join(run.worktreePath!, "plan-link"); fs.symlinkSync(external, link);
    await runGit(run.worktreePath!, ["add", "plan-link"]); await runGit(run.worktreePath!, ["commit", "-m", "captured link"]);
    await adapter.complete("A");
    await waitFor(() => client.call<WorkflowStatusOutput>("workflow.status"), status => status.scoreboard.totalActiveRuns === 0);
    service.registerArtifact({ taskId: "A", kind: "plan", contentPath: link });
    expect((await client.call<GcOutput>("gc", {})).protected).toContainEqual(expect.objectContaining({ target: run.worktreePath, reason: "artifact_reference" }));
    service.snapshots.updateTaskArtifactsStatus("A", "DISCARDED");
    fs.writeFileSync(path.join(run.worktreePath!, "later.txt"), "user work");
    await runGit(run.worktreePath!, ["add", "later.txt"]); await runGit(run.worktreePath!, ["commit", "-m", "later user work"]);
    expect((await client.call<GcOutput>("gc", { apply: true })).protected).toContainEqual(expect.objectContaining({ target: run.worktreePath, reason: "unrecorded_commit" }));
    expect(fs.existsSync(run.worktreePath!)).toBe(true);
  });
  it("persists unknown adapter and Git dispatch failures in workflow status", async () => {
    const { service, client } = await fixture("missing");
    service.createTask({ id: "A", title: "A" });
    await client.call("scheduler.tick");
    const status = await client.call<WorkflowStatusOutput>("workflow.status");
    expect(status.diagnostics).toContainEqual(expect.objectContaining({ taskId: "A", stage: "dispatch", code: "ADAPTER_ERROR" }));
    const spy = vi.spyOn(WorktreeManager.prototype, "create").mockRejectedValue(new Error("injected checkout failure"));
    try { await expect(client.call("run.spawn", { taskId: "A" })).rejects.toThrow("injected checkout failure"); }
    finally { spy.mockRestore(); }
    expect((await client.call<WorkflowStatusOutput>("workflow.status")).diagnostics).toContainEqual(expect.objectContaining({ taskId: "A", stage: "startup", message: expect.stringContaining("checkout failure") }));
  });

  it("counts retained directories, enforces disk capacity and protects artifact paths during idempotent GC", async () => {
    const { service, client, adapter } = await fixture();
    service.createTask({ id: "A", title: "A" }); service.createTask({ id: "B", title: "B" });
    const run = await client.call<AgentRunRecord>("run.spawn", { taskId: "A" });
    const activePlan = await client.call<GcOutput>("gc", {});
    expect(activePlan.candidates.some(item => item.target === run.worktreePath)).toBe(false);
    await adapter.complete("A");
    await waitFor(() => client.call<WorkflowStatusOutput>("workflow.status"), status => status.scoreboard.totalActiveRuns === 0);
    const status = await client.call<WorkflowStatusOutput>("workflow.status");
    expect(status.storage).toMatchObject({ actualWorktrees: 1, retainedWorktrees: 1 });
    expect(status.storage.worktreeBytes).toBeGreaterThan(0);
    await expect(client.call("run.spawn", { taskId: "B" })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
    const plan = await client.call<GcOutput>("gc", {});
    expect(plan.candidates).toContainEqual(expect.objectContaining({ kind: "worktree", target: run.worktreePath }));
    expect(fs.existsSync(run.worktreePath!)).toBe(true);
    const artifact = path.join(run.worktreePath!, "retained-plan.md"); fs.writeFileSync(artifact, "keep");
    service.registerArtifact({ taskId: "A", kind: "plan", contentPath: artifact });
    expect((await client.call<GcOutput>("gc", { apply: true })).removed).not.toContain(run.worktreePath);
    service.snapshots.updateTaskArtifactsStatus("A", "DISCARDED");
    expect((await client.call<GcOutput>("gc", {})).protected).toContainEqual(expect.objectContaining({ target: run.worktreePath, reason: "uncommitted_changes" }));
    fs.unlinkSync(artifact);
    expect((await client.call<GcOutput>("gc", { apply: true })).removed).toContain(run.worktreePath);
    expect(fs.existsSync(run.worktreePath!)).toBe(false);
    expect((await client.call<GcOutput>("gc", { apply: true })).removed).toEqual([]);
    await client.call("run.spawn", { taskId: "B" });
  });

  it("keeps cleanup failures visible and never deletes a registered worktree after a failed Git removal", async () => {
    const { service, client } = await fixture(); service.createTask({ id: "A", title: "A" });
    const run = await client.call<AgentRunRecord>("run.spawn", { taskId: "A" });
    const spy = vi.spyOn(WorktreeManager.prototype, "remove").mockRejectedValue(new Error("injected cleanup failure"));
    try { await client.call("run.cancel", { runId: run.id }); } finally { spy.mockRestore(); }
    const status = await client.call<WorkflowStatusOutput>("workflow.status");
    expect(status.diagnostics).toContainEqual(expect.objectContaining({ runId: run.id, stage: "cleanup" }));
    expect(fs.existsSync(run.worktreePath!)).toBe(true);
    await client.call("gc", { apply: true });
  });

  it("protects pinned and artifact-referenced input refs, then collects only the retired ref", async () => {
    const { service, client } = await fixture(); const repo = service.paths.repoRoot;
    service.createTask({ id: "A", title: "A" });
    const snapshot = service.createSnapshot({ kind: "dependency_input", gitCommit: (await getHeadCommit(repo))! });
    const ref = `refs/issueq/inputs/${snapshot.id}`;
    await anchorCommitRef(repo, ref, snapshot.gitCommit);
    fs.writeFileSync(path.join(repo, "next.txt"), "next");
    await runGit(repo, ["add", "next.txt"]); await runGit(repo, ["commit", "-m", "next"]);
    service.createSnapshot({ gitCommit: (await getHeadCommit(repo))! });
    const run = service.createRunRecord({ taskId: "A", role: "planner", adapter: "mock", baseSnapshotId: snapshot.id });
    service.pinSnapshot(snapshot.id, run.id);
    expect((await client.call<GcOutput>("gc", { apply: true })).removed).not.toContain(ref);
    service.finishInterruptedRun(run.id, "CANCELLED", "done", "test");
    service.registerArtifact({ taskId: "A", kind: "plan", snapshotId: snapshot.id, contentPath: ".issueq/artifacts/retained.md" });
    expect((await client.call<GcOutput>("gc", { apply: true })).removed).not.toContain(ref);
    service.snapshots.updateTaskArtifactsStatus("A", "DISCARDED");
    expect((await client.call<GcOutput>("gc", { apply: true })).removed).toContain(ref);
    expect(service.getSnapshot(snapshot.id).gitCommit).toBe(snapshot.gitCommit);
  });
});
