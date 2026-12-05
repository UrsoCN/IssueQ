import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { IssueQService } from "@issueq/core";
import { captureGitFileHashes, getHeadCommit, runGit, WorktreeManager } from "@issueq/git";
import { DaemonClient, ShellAdapter, SupervisorDaemon } from "@issueq/runtime";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
async function fixture() {
  const repo = await createTestGitRepo(scope, "issueq-recovery-effects-");
  const { service } = scope.initWorkspace(repo);
  service.createTask({ id: "A", title: "A", initialStatus: "READY" });
  return { repo, service };
}
async function start(repo: string) {
  const supervisor = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  return supervisor;
}

describe("Cross-entity and external-side-effect recovery", () => {
  it.each(["start", "activate"])("rejects dependency changes during asynchronous %s", async (point) => {
    const { repo, service } = await fixture();
    await start(repo);
    const client = DaemonClient.forRepo(repo);
    await client.call("run.spawn", { taskId: "A", adapter: "shell", instructions: "echo old > api.txt; git add api.txt; git commit -m api" });
    await waitFor(() => service.getTask("A"), (task) => task.status === "QA_PENDING");
    service.createTask({ id: "B", title: "B" });
    service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached = false;
    const original = ShellAdapter.prototype.start;
    const spy = vi.spyOn(ShellAdapter.prototype, "start").mockImplementation(async function(this: ShellAdapter, request) {
      const handle = await original.call(this, request);
      if (request.taskId !== "B") return handle;
      if (point === "start") { reached = true; await gate; return handle; }
      return { ...handle, activate: async (check) => { reached = true; await gate; await handle.activate?.(check); } };
    });
    const marker = path.join(scope.tempDir("issueq-stale-action-"), "executed");
    const launch = client.call("run.spawn", { taskId: "B", adapter: "shell", instructions: `touch '${marker}'` }).then(() => null, (error: unknown) => error);
    try {
      await waitFor(() => reached, Boolean);
      const old = service.getTask("A").headCommit;
      service.transitionTask("A", "QA_FAILED");
      await client.call("run.spawn", { taskId: "A", role: "repair", adapter: "shell", instructions: "echo new > api.txt; git add api.txt; git commit -m repair" });
      await waitFor(() => service.getTask("A"), (task) => task.status === "QA_PENDING" && task.headCommit !== old);
      release();
      expect(await launch).toMatchObject({ code: "DEPENDENCY_UNSATISFIED" });
      expect(fs.existsSync(marker)).toBe(false);
      expect(service.listActiveRuns()).toHaveLength(0);
    } finally { release(); await launch; spy.mockRestore(); }
  });

  it("repairs legacy terminal QA projections without replacing the recorded verdict", async () => {
    const { repo, service } = await fixture();
    const head = (await getHeadCommit(repo))!;
    service.transitionTask("A", "ACTION_READY"); service.transitionTask("A", "EXECUTING");
    service.transitionTask("A", "QA_PENDING", { headCommit: head });
    const coding = service.createRunRecord({ taskId: "A", role: "coding", adapter: "mock" });
    service.transitionRun(coding.id, "STARTING"); service.transitionRun(coding.id, "RUNNING");
    service.transitionRun(coding.id, "COMPLETED", { outputCommit: head });
    service.recordCompletion({ taskId: "A", runId: coding.id, baseCommit: head, outputCommit: head });
    const run = service.createRunRecord({ taskId: "A", role: "qa", adapter: "mock", baseCommit: head });
    const qa = service.createQARun({ taskId: "A", agentRunId: run.id, targetCommit: head });
    service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
    service.transitionQARun(qa.id, "RUNNING");
    service.updateCompletionQaStatus("A", "RUNNING", head);
    service.transitionRun(run.id, "COMPLETED", { exitCode: 0 });
    service.transitionQARun(qa.id, "PASSED");
    service.db.prepare("UPDATE qa_runs SET reported_verdict = status WHERE id = ?").run(qa.id);
    const daemon = await start(repo);
    expect(service.getTask("A").status).toBe("QA_PASSED");
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("PASSED");
    await daemon.stop(); await start(repo);
    expect(service.getQARun(qa.id).reportedVerdict).toBe("PASSED");
    expect(service.getTask("A").status).toBe("QA_PASSED");
  });

  it("cancels a PID-persisted launch before activation without executing its command", async () => {
    const { repo, service } = await fixture();
    await start(repo);
    const marker = path.join(scope.tempDir("issueq-activation-gate-"), "started");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let atActivation = false;
    const original = ShellAdapter.prototype.start;
    const spy = vi.spyOn(ShellAdapter.prototype, "start").mockImplementation(async function(this: ShellAdapter, request) {
      const handle = await original.call(this, request);
      return { ...handle, activate: async (beforeExecute) => { atActivation = true; await gate; await handle.activate?.(beforeExecute); } };
    });
    const client = DaemonClient.forRepo(repo);
    const launch = client.call("run.spawn", { taskId: "A", adapter: "shell",
      instructions: `node -e 'require("fs").writeFileSync(${JSON.stringify(marker)}, "started")'; sleep 30` })
      .then(() => false, () => true);
    try {
      await waitFor(() => atActivation, Boolean);
      const run = service.listActiveRuns()[0]!;
      const cancel = client.call("run.cancel", { runId: run.id });
      await waitFor(() => service.getRun(run.id), (current) => current.status === "CANCELLED");
      release();
      expect(await launch).toBe(true);
      await cancel;
      expect(fs.existsSync(marker)).toBe(false);
      expect(service.listActiveRuns()).toHaveLength(0);
    } finally { release(); spy.mockRestore(); }
  });

  it("does not attribute a later main-workspace commit to a legacy terminal Run with no output", async () => {
    const { repo, service } = await fixture();
    const base = (await getHeadCommit(repo))!;
    const run = service.createRunRecord({ taskId: "A", role: "coding", adapter: "shell", baseCommit: base });
    service.transitionRun(run.id, "STARTING");
    service.transitionRun(run.id, "RUNNING");
    service.transitionTask("A", "ACTION_READY");
    service.transitionTask("A", "EXECUTING");
    service.transitionRun(run.id, "COMPLETED");
    fs.writeFileSync(path.join(repo, "unrelated.txt"), "unrelated change");
    await runGit(repo, ["add", "unrelated.txt"]);
    await runGit(repo, ["commit", "-m", "unrelated"]);
    await start(repo);
    expect(service.getTask("A").status).toBe("ACTION_READY");
    expect(service.getTask("A").headCommit).toBeNull();
    expect(service.listCompletionBuffer()).toHaveLength(0);
  });

  it("replays a durable Prep result and resumes validation with dispatch paused", async () => {
    const { repo, service } = await fixture();
    const base = (await getHeadCommit(repo))!;
    const snapshot = service.createSnapshot({ gitCommit: base, files: await captureGitFileHashes(repo, base) });
    const run = service.createRunRecord({ taskId: "A", role: "prep", adapter: "mock", baseCommit: base });
    service.bindRunInput(run.id, base, snapshot.id);
    service.pinSnapshot(snapshot.id, run.id);
    service.transitionRun(run.id, "STARTING");
    service.transitionRun(run.id, "RUNNING");
    service.transitionTask("A", "PREPARING");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "prepared", preparation: {
      baseSnapshotId: snapshot.id, manifest: { snapshotId: snapshot.id, artifacts: [], read_set: [] },
    } });
    await start(repo);
    expect(service.getRun(run.id).status).toBe("COMPLETED");
    expect(service.getTask("A").status).toBe("ACTION_READY");
    expect(service.getSnapshot(snapshot.id).refCount).toBe(0);
    expect(service.getTaskPreparation("A")).not.toBeNull();
  });

  it("reconciles a legacy COMPLETED / EXECUTING Run, pins and completion once across restarts", async () => {
    const { repo, service } = await fixture();
    const base = (await getHeadCommit(repo))!;
    const snapshot = service.createSnapshot({ gitCommit: base, files: await captureGitFileHashes(repo, base) });
    const run = service.createRunRecord({ taskId: "A", role: "coding", adapter: "shell", baseCommit: base });
    service.bindRunInput(run.id, base, snapshot.id);
    service.pinSnapshot(snapshot.id, run.id);
    service.transitionRun(run.id, "STARTING");
    service.transitionRun(run.id, "RUNNING");
    service.transitionTask("A", "ACTION_READY");
    service.transitionTask("A", "EXECUTING");
    fs.writeFileSync(path.join(repo, "result.txt"), "result");
    await runGit(repo, ["add", "result.txt"]);
    await runGit(repo, ["commit", "-m", "result"]);
    const output = (await getHeadCommit(repo))!;
    service.transitionRun(run.id, "COMPLETED", { outputCommit: output });
    const supervisor = await start(repo);
    expect(service.getTask("A")).toMatchObject({ status: "QA_PENDING", headCommit: output });
    expect(service.listCompletionBuffer()).toHaveLength(1);
    expect(service.getSnapshot(snapshot.id).refCount).toBe(0);
    await supervisor.stop();
    await start(repo);
    expect(service.listCompletionBuffer()).toHaveLength(1);
  });

  it("compensates a Worktree created before startup persistence fails", async () => {
    const { repo, service } = await fixture();
    await start(repo);
    const original = WorktreeManager.prototype.create;
    const spy = vi.spyOn(WorktreeManager.prototype, "create").mockImplementation(async function(this: WorktreeManager, options) {
      await original.call(this, options);
      throw new Error("crash after git worktree add");
    });
    try {
      await expect(DaemonClient.forRepo(repo).call("task.prepare", { taskId: "A" })).rejects.toBeDefined();
    } finally { spy.mockRestore(); }
    expect(fs.readdirSync(service.paths.worktreesDir)).toHaveLength(0);
    expect((await new WorktreeManager(repo, service.paths.worktreesDir).list())).toHaveLength(1);
  });

  it("does not execute a Shell command until PID and Task state have been persisted", async () => {
    const { repo, service } = await fixture();
    await start(repo);
    const marker = path.join(scope.tempDir("issueq-worker-gate-"), "started");
    const original = IssueQService.prototype.transitionRun;
    const spy = vi.spyOn(IssueQService.prototype, "transitionRun").mockImplementation(function(this: IssueQService, id, status, patch) {
      if (status === "RUNNING") {
        execFileSync("sleep", ["0.2"]);
        throw new Error("injected PID persistence failure");
      }
      return original.call(this, id, status, patch);
    });
    try {
      await expect(DaemonClient.forRepo(repo).call("run.spawn", { taskId: "A", adapter: "shell",
        instructions: `node -e 'require("fs").writeFileSync(${JSON.stringify(marker)}, "started")'; sleep 30` })).rejects.toBeDefined();
    } finally { spy.mockRestore(); }
    expect(fs.existsSync(marker)).toBe(false);
    expect(service.listActiveRuns()).toHaveLength(0);
  });
});
