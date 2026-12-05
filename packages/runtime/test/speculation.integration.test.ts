import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry, DaemonClient, SupervisorDaemon, ShellAdapter, isProcessAlive } from "@issueq/runtime";
import { runGit } from "@issueq/git";
import type { AgentRunRecord, SchedulerStateOutput } from "@issueq/protocol";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";

const scope = createTestScope();
describe("obsolete speculative preparation cleanup", () => {
  it("rejects a specification changed during asynchronous worker startup", async () => {
    const repo = await createTestGitRepo(scope, "issueq-spec-start-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const controlled = new ControlledAdapter({ onStart: () => service.updateTask({ taskId: "T", description: "changed during start" }) });
    const registry = new AdapterRegistry(); registry.register(controlled);
    const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters: registry, scheduler: { enabled: false } }); scope.defer(() => supervisor.stop()); await supervisor.start();
    await expect(DaemonClient.forRepo(repo).call("task.prepare", { taskId: "T" })).rejects.toMatchObject({ code: "DEPENDENCY_UNSATISFIED" });
    expect(controlled.requests).toHaveLength(0); expect(service.listActiveRuns()).toEqual([]);
    expect(service.getTask("T")).toMatchObject({ status: "READY", retryCount: 0 });
    expect(service.listTerminalRuns()[0]!.status).toBe("CANCELLED");
  });
  it("limits costly speculative work at scheduler and manual admission while allowing mandatory Prep", async () => {
    const repo = await createTestGitRepo(scope, "issueq-measured-admission-"); const { service } = scope.initWorkspace(repo);
    const config = service.loadConfig(); config.concurrency.coding = 0; config.concurrency.prep = 4;
    config.scheduler.speculativePrepEnabled = true; config.scheduler.speculativeBudget = 4;
    config.scheduler.speculationPolicy = { mode: "measured", minSamples: 3, windowSize: 20, wasteBudgetMs: 150 };
    fs.writeFileSync(service.paths.configPath, JSON.stringify(config));
    for (let i = 0; i < 3; i++) {
      const taskId = `Old${i}`; service.createTask({ id: taskId, title: taskId });
      const run = service.createRunRecord({ taskId, role: "prep", adapter: "mock", speculative: true });
      service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING"); service.finishInterruptedRun(run.id, "FAILED", "old expensive attempt", "test");
      service.db.prepare("UPDATE events SET created_at = ? WHERE entity_id = ? AND type = 'RUN_STARTED'").run("2026-12-06T00:00:00.000Z", run.id);
      service.db.prepare("UPDATE events SET created_at = ? WHERE entity_id = ? AND type = 'RUN_FAILED'").run("2026-12-06T00:00:00.100Z", run.id);
    }
    service.createTask({ id: "A", title: "A" }); service.createTask({ id: "Mandatory", title: "Mandatory" });
    for (const id of ["B", "C", "D"]) { service.createTask({ id, title: id }); service.addTaskDependency({ taskId: id, dependsOnTaskId: "A", depStage: "action" }); }
    const controlled = new ControlledAdapter(); const registry = new AdapterRegistry(); registry.register(controlled);
    const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters: registry, scheduler: { enabled: false } }); scope.defer(() => supervisor.stop()); await supervisor.start();
    const client = DaemonClient.forRepo(repo);
    await client.call("scheduler.tick", { force: true });
    expect(controlled.requests).toHaveLength(1); const first = controlled.requests[0]!;
    const other = ["B", "C", "D"].find(id => id !== first.taskId)!;
    await expect(client.call("task.prepare", { taskId: other })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
    await client.call("task.prepare", { taskId: "Mandatory" }); expect(controlled.requests).toHaveLength(2);
    config.scheduler.speculativeBudget = 0; fs.writeFileSync(service.paths.configPath, JSON.stringify(config));
    await client.call("scheduler.tick", { force: true }); expect(service.getRun(first.runId).status).toBe("RUNNING");
    expect((await client.call<SchedulerStateOutput>("scheduler.status")).speculation).toMatchObject({ effectiveBudget: 0, reason: "measured" });
  });
  it("keeps an RCU reader through unrelated changes but cancels obsolete specs without retry or pause", async () => {
    const repo = await createTestGitRepo(scope, "issueq-spec-cancel-"); const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "A", title: "A" }); service.createTask({ id: "B", title: "B" }); service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A", depStage: "action" });
    const registry = new AdapterRegistry(); registry.register(new ShellAdapter({ killGraceMs: 50 }));
    const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters: registry, scheduler: { enabled: false } }); scope.defer(() => supervisor.stop()); await supervisor.start();
    const client = DaemonClient.forRepo(repo);
    const run = await client.call<AgentRunRecord>("task.prepare", { taskId: "B", adapter: "shell", instructions: "sleep 60" });
    expect(run.preparationSpecificationKey).toBe(service.getTaskSpecificationKey("B"));
    fs.writeFileSync(path.join(repo, "unrelated.txt"), "unrelated"); await runGit(repo, ["add", "unrelated.txt"]); await runGit(repo, ["commit", "-m", "unrelated"]);
    await client.call("scheduler.tick", { force: true }); expect(service.getRun(run.id).status).toBe("RUNNING");
    await client.call("task.update", { taskId: "B", description: "new requirements" });
    await client.call("scheduler.tick", { force: true });
    await waitFor(() => service.getRun(run.id), current => current.status === "CANCELLED");
    expect(isProcessAlive(run.pid!)).toBe(false); expect(fs.existsSync(run.worktreePath!)).toBe(false);
    expect(service.getSnapshot(run.baseSnapshotId!).refCount).toBe(0); expect(service.getTask("B")).toMatchObject({ status: "READY", retryCount: 0, automation: { paused: false } });
    expect(service.listPendingRunFinalizations()).toEqual([]);
  });
});
