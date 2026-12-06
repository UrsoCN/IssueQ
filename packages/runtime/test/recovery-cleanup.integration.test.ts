import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { IssueQService } from "@issueq/core";
import { getHeadCommit, resolveRef, runGit, WorktreeManager } from "@issueq/git";
import { SupervisorDaemon } from "@issueq/runtime";
import { createTestGitRepo, createTestScope } from "../../../test/helpers.js";
import type { AgentRole } from "@issueq/protocol";

const scope = createTestScope();

function failedRun(service: IssueQService, taskId: string, workspace: string, role: AgentRole = "qa") {
  const run = service.createRunRecord({ taskId, role, adapter: "mock", worktreePath: workspace });
  service.stageRunFinalization({ runId: run.id, status: "FAILED", summary: "already applied" });
  service.applyRunFinalization(run.id);
  return run;
}

async function start(repo: string) {
  const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
  scope.defer(() => daemon.stop());
  await daemon.start();
  return daemon;
}

describe("directed startup recovery", () => {
  it("does not revisit cleaned historical runs or emit bogus Git removal diagnostics", async () => {
    const repo = await createTestGitRepo(scope, "issueq-directed-cleanup-");
    const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "A", title: "history" });
    for (let i = 0; i < 40; i++) failedRun(service, "A", path.join(service.paths.worktreesDir, "gone-" + i));
    const remove = vi.spyOn(WorktreeManager.prototype, "remove");
    const release = vi.spyOn(IssueQService.prototype, "releaseRunSnapshot");
    const historical = vi.spyOn(IssueQService.prototype, "listTerminalRuns");
    try {
      const first = await start(repo);
      await first.stop();
      await start(repo);
      expect(remove.mock.calls.length).toBe(0);
      expect(release.mock.calls.length).toBe(0);
      expect(historical.mock.calls.length).toBe(0);
      expect(service.listDiagnostics()).toEqual([]);
    } finally { remove.mockRestore(); release.mockRestore(); historical.mockRestore(); }
  });

  it("cleans only real terminal leftovers, releases live pins once and preserves successful/unknown worktrees", async () => {
    const repo = await createTestGitRepo(scope, "issueq-leftovers-");
    const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "A", title: "QA" });
    service.createTask({ id: "B", title: "Coding" });
    const head = (await getHeadCommit(repo))!;
    const manager = new WorktreeManager(repo, service.paths.worktreesDir);
    const actual = await manager.create({ name: "failed", baseRef: head });
    const ghost = await manager.create({ name: "registered-ghost", baseRef: head });
    const retained = await manager.create({ name: "successful", baseRef: head });
    const partial = manager.pathFor("partial");
    fs.mkdirSync(partial); fs.writeFileSync(path.join(partial, "partial.txt"), "partial");
    const unknown = manager.pathFor("unknown"); fs.mkdirSync(unknown);
    const withPin = failedRun(service, "A", actual.path);
    failedRun(service, "A", ghost.path);
    fs.rmSync(ghost.path, { recursive: true });
    failedRun(service, "A", partial);
    const coding = service.createRunRecord({ taskId: "B", role: "coding", adapter: "mock", worktreePath: retained.path, baseCommit: head });
    service.transitionRun(coding.id, "STARTING"); service.transitionRun(coding.id, "RUNNING");
    service.stageRunFinalization({ runId: coding.id, status: "COMPLETED", summary: "already applied", outputCommit: head });
    service.applyRunFinalization(coding.id);
    failedRun(service, "A", retained.path); // Reused path must retain the successful Coding owner's workspace.
    const snapshot = service.createSnapshot({ gitCommit: head });
    service.snapshots.pinSnapshot(snapshot.id, withPin.id); // Low-level fixture for legacy terminal ownership left after projection/cleanup.
    const first = await start(repo);
    expect(service.getSnapshot(snapshot.id).refCount).toBe(0);
    expect(fs.existsSync(actual.path)).toBe(false);
    expect(fs.existsSync(ghost.path)).toBe(false);
    expect(fs.existsSync(partial)).toBe(false);
    expect(fs.existsSync(retained.path)).toBe(true);
    expect(fs.existsSync(unknown)).toBe(true);
    expect((await manager.list()).map(item => item.path)).not.toContain(ghost.path);
    expect(service.listDiagnostics()).toEqual([]);
    const releases = service.events.readSince({ limit: 1000 }).events.filter(event => event.type === "SNAPSHOT_RELEASED").length;
    await first.stop(); await start(repo);
    expect(service.events.readSince({ limit: 1000 }).events.filter(event => event.type === "SNAPSHOT_RELEASED").length).toBe(releases);
    expect(service.listDiagnostics()).toEqual([]);
  });

  it("repairs missing/mismatched task refs, removes obsolete known refs and leaves unknown refs alone", async () => {
    const repo = await createTestGitRepo(scope, "issueq-task-ref-recovery-");
    const { service } = scope.initWorkspace(repo);
    const base = (await getHeadCommit(repo))!;
    fs.writeFileSync(path.join(repo, "new.txt"), "new");
    await runGit(repo, ["add", "new.txt"]); await runGit(repo, ["commit", "-m", "new"]);
    const head = (await getHeadCommit(repo))!;
    for (const id of ["missing", "wrong", "correct", "obsolete"]) service.createTask({ id, title: id });
    // Known task projections can outlive their terminal Run history.
    service.db.prepare("UPDATE tasks SET head_commit = ? WHERE id != 'obsolete'").run(head);
    for (const [id, commit] of [["wrong", base], ["correct", head], ["obsolete", base], ["unknown", base]]) {
      await runGit(repo, ["update-ref", `refs/issueq/tasks/${id}`, commit!]);
    }
    const first = await start(repo);
    for (const id of ["missing", "wrong", "correct"]) expect(await resolveRef(repo, `refs/issueq/tasks/${id}`)).toBe(head);
    expect(await resolveRef(repo, "refs/issueq/tasks/obsolete")).toBeNull();
    expect(await resolveRef(repo, "refs/issueq/tasks/unknown")).toBe(base);
    await first.stop();
    const sync = vi.spyOn(SupervisorDaemon.prototype as unknown as { syncTaskCommitRef(taskId: string): Promise<void> }, "syncTaskCommitRef");
    try { await start(repo); expect(sync).not.toHaveBeenCalled(); }
    finally { sync.mockRestore(); }
  });
});
