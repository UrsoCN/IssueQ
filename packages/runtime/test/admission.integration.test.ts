import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { IssueQService } from "@issueq/core";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { AgentRunRecord, WorkflowStatusOutput } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();

async function fixture(limits: Record<string, unknown> = {}) {
  const repo = await createTestGitRepo(scope, "issueq-admit-");
  const { service } = scope.initWorkspace(repo);
  const config = service.loadConfig();
  fs.writeFileSync(service.paths.configPath, JSON.stringify({ ...config, ...limits }));
  const controlled = new ControlledAdapter({ prepManifestForTask: () => ({}) });
  const adapters = new AdapterRegistry();
  adapters.register(controlled);
  const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  const client = DaemonClient.forRepo(repo);
  const spawn = (taskId: string, extra = {}) => client.call<AgentRunRecord>("run.spawn", { taskId, ...extra });
  return { service, controlled, client, spawn, adapters };
}

describe("Shared worker admission", () => {
  it("does not let a rejected daemon's shutdown cancel the elected owner's workers", async () => {
    const { service, spawn, controlled } = await fixture(); service.createTask({ id: "A", title: "A" });
    const run = await spawn("A");
    const rejected = new SupervisorDaemon({ repoRoot: service.paths.repoRoot, scheduler: { enabled: false } });
    scope.defer(() => rejected.stop());
    await expect(rejected.start()).rejects.toMatchObject({ code: "ALREADY_EXISTS" });
    await rejected.stop();
    expect(service.getRun(run.id).status).toBe("RUNNING");
    expect(service.getTask("A").status).toBe("EXECUTING"); expect(controlled.requests).toHaveLength(1);
  });
  it("atomically claims a task across simultaneous RPCs and scheduler dispatch", async () => {
    const { service, controlled, client, spawn } = await fixture();
    service.createTask({ id: "A", title: "A" });
    const results = await Promise.allSettled([spawn("A"), spawn("A"), client.call("scheduler.tick")]);
    expect(results[2]!.status).toBe("fulfilled");
    expect(results.slice(0, 2).filter((result) => result.status === "fulfilled").length).toBeLessThanOrEqual(1);
    expect(controlled.requests).toHaveLength(1);
    expect(service.listActiveRuns()).toHaveLength(1);
  });

  it.each(["coding", "prep", "qa"])("enforces %s limits on every manual transport", async (role) => {
    const { service, controlled, client, spawn } = await fixture({
      concurrency: { planner: 1, prep: 1, coding: 1, qa: 1, repair: 1, integrator: 1 },
    });
    for (const id of ["A", "B"]) service.createTask({ id, title: id });
    const method = role === "prep" ? "task.prepare" : role === "qa" ? "qa.submit" : "run.spawn";
    await client.call(method, { taskId: "A" });
    await expect(spawn("B", { role })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
    expect(controlled.requests).toHaveLength(1);
    expect(service.listActiveRuns()).toHaveLength(1);
  });

  it("enforces Worktree and speculative reservations before asynchronous startup", async () => {
    const { service, client, spawn } = await fixture({ maxWorktrees: 1 });
    for (const id of ["A", "B"]) service.createTask({ id, title: id });
    await spawn("A");
    await expect(client.call("task.prepare", { taskId: "B" })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
    await client.call("run.cancel", { runId: service.listActiveRuns()[0]!.id });
    const config = service.loadConfig();
    fs.writeFileSync(service.paths.configPath, JSON.stringify({ ...config, scheduler: { ...config.scheduler, speculativeBudget: 0 } }));
    service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A", depStage: "action" });
    await expect(client.call("task.prepare", { taskId: "B" })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
  });

  it("replays an idempotency key without creating another worker and rejects changed input", async () => {
    const { service, controlled, spawn } = await fixture();
    service.createTask({ id: "A", title: "A" });
    const [first, retry] = await Promise.all([spawn("A", { idempotencyKey: "request-1" }), spawn("A", { idempotencyKey: "request-1" })]);
    expect(first.id).toBe(retry.id);
    expect(controlled.requests).toHaveLength(1);
    await expect(spawn("A", { idempotencyKey: "request-1", instructions: "changed" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await controlled.complete("A");
    await waitFor(() => service.getRun(first.id), (run) => run.status === "COMPLETED");
    expect((await spawn("A", { idempotencyKey: "request-1" })).id).toBe(first.id);
    expect(controlled.requests).toHaveLength(0);
  });

  it("cancels a created handle and releases admission when PID persistence fails", async () => {
    const { service, controlled, client, spawn } = await fixture();
    service.createTask({ id: "A", title: "A" });
    const original = IssueQService.prototype.transitionRun;
    const spy = vi.spyOn(IssueQService.prototype, "transitionRun").mockImplementation(function (this: IssueQService, id, status, patch) {
      if (status === "RUNNING") throw new Error("injected PID persistence failure");
      return original.call(this, id, status, patch);
    });
    try { await expect(spawn("A")).rejects.toThrow("injected PID persistence failure"); }
    finally { spy.mockRestore(); }
    expect(controlled.requests).toHaveLength(0);
    expect(service.listActiveRuns()).toHaveLength(0);
    const status = await client.call<WorkflowStatusOutput>("workflow.status");
    expect(status.scoreboard.roles.coding.active).toBe(0);
    expect(status.scoreboard.worktrees.active).toBe(0);
    expect(service.getTask("A").status).toBe("READY");
    expect(fs.readdirSync(service.paths.worktreesDir)).toHaveLength(0);
    await spawn("A");
  });

  it("checks adapter capabilities before reserving or claiming", async () => {
    const { service, controlled, client, adapters } = await fixture();
    service.createTask({ id: "A", title: "A" });
    adapters.register({ name: "coding-only", capabilities: ["coding"], start: (request) => controlled.start(request) });
    await expect(client.call("qa.submit", { taskId: "A", adapter: "coding-only" })).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    expect(service.listActiveRuns()).toHaveLength(0);
    expect((await client.call<WorkflowStatusOutput>("workflow.status")).scoreboard.worktrees.active).toBe(0);
  });

  it("retries a timed-out client while Adapter startup is pending without a duplicate process", async () => {
    const { service, controlled, client, adapters } = await fixture();
    service.createTask({ id: "A", title: "A" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    scope.defer(release);
    adapters.register({ name: "slow", capabilities: ["coding"], start: async (request) => { await gate; return controlled.start(request); } });
    const input = { taskId: "A", adapter: "slow", idempotencyKey: "timeout-retry" };
    await expect(client.call("run.spawn", input, 50)).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
    const retry = client.call<AgentRunRecord>("run.spawn", input);
    release();
    const run = await retry;
    expect(service.listActiveRuns().map((active) => active.id)).toEqual([run.id]);
    expect(controlled.requests).toHaveLength(1);
  });
});
