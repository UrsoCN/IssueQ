import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { IssueQService } from "@issueq/core";
import { WorktreeManager, getHeadCommit, runGit } from "@issueq/git";
import { AdapterRegistry, DaemonClient, SupervisorDaemon, type SchedulerLoop, type AgentRunResult } from "@issueq/runtime";
import type { AgentRunRecord, IntegrationRecord, QaSubmitOutput } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";
import type { IntegrationCoordinator } from "../src/integration.js";

const scope = createTestScope();
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  scope.defer(release);
  return { promise, release };
}
type Internals = {
  service: IssueQService;
  schedulerLoop: SchedulerLoop;
  integrationCoordinator: IntegrationCoordinator;
  maintenanceRunning: boolean;
  mutationBarrier: Promise<void> | null;
  validateReadyPreparations(): Promise<number>;
  checkExpiredLeases(): Promise<void>;
  exclusiveMutation<T>(operation: () => Promise<T>): Promise<T>;
};
async function fixture(leaseMs = 10_000) {
  const repo = await createTestGitRepo(scope, "issueq-barrier-");
  scope.initWorkspace(repo);
  const adapter = new ControlledAdapter(); const adapters = new AdapterRegistry(); adapters.register(adapter);
  const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, leaseMs, heartbeatIntervalMs: 50, leaseCheckIntervalMs: 50, scheduler: { enabled: false } });
  scope.defer(() => daemon.stop()); await daemon.start();
  const runtime = daemon as unknown as Internals;
  return { repo, adapter, runtime, service: runtime.service, client: DaemonClient.forRepo(repo) };
}

describe("two-stage exclusive mutation drain", () => {
  it("waits for a background scheduler tick, rejects new writes and keeps dependency/completion reads available", async () => {
    const { runtime, client, service } = await fixture();
    service.createTask({ id: "T", title: "T" }); service.transitionTask("T", "BLOCKED");
    const validation = gate(); let validating = false;
    const spy = vi.spyOn(runtime, "validateReadyPreparations").mockImplementationOnce(async () => {
      validating = true; await validation.promise; return 0;
    });
    scope.defer(() => spy.mockRestore());
    await client.call("scheduler.start");
    await waitFor(() => validating, Boolean);
    const operation = gate(); let entered = false;
    const exclusive = runtime.exclusiveMutation(async () => { entered = true; await operation.promise; return "done"; });
    scope.defer(async () => { validation.release(); operation.release(); await exclusive; });
    await client.call("daemon.status");
    expect(entered).toBe(false);
    await expect(client.call("task.create", { id: "NEW", title: "NEW" })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
    for (const [method, params] of [["task.dep.list", { taskId: "T" }], ["task.dep.check", { taskId: "T" }], ["completion.list", {}]] as const) {
      await expect(client.call(method, params)).resolves.toBeDefined();
    }
    validation.release(); await waitFor(() => entered, Boolean);
    for (const [method, params] of [["task.dep.list", { taskId: "T" }], ["task.dep.check", { taskId: "T" }], ["completion.list", {}]] as const) {
      await expect(client.call(method, params)).resolves.toBeDefined();
    }
    await expect(client.call("scheduler.tick")).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
    operation.release(); expect(await exclusive).toBe("done");
  });

  it("allows a worker finalizer created while draining to settle, then freezes later completion and heartbeat writes", async () => {
    const { runtime, adapter, service, client } = await fixture();
    for (const id of ["EARLY", "LATE"]) { service.createTask({ id, title: id }); service.transitionTask(id, "BLOCKED"); }
    const early = await client.call<AgentRunRecord>("run.spawn", { taskId: "EARLY", role: "planner", createWorktree: false });
    const late = await client.call<AgentRunRecord>("run.spawn", { taskId: "LATE", role: "planner", createWorktree: false });
    const validation = gate(); let validating = false;
    const spy = vi.spyOn(runtime, "validateReadyPreparations").mockImplementationOnce(async () => {
      validating = true; await validation.promise; return 0;
    }); scope.defer(() => spy.mockRestore());
    await client.call("scheduler.start"); await waitFor(() => validating, Boolean);
    const operation = gate(); let entered = false;
    const exclusive = runtime.exclusiveMutation(async () => { entered = true; await operation.promise; });
    scope.defer(async () => { validation.release(); operation.release(); await exclusive; });
    await adapter.complete("EARLY", "planner");
    await waitFor(() => service.getRun(early.id).status, status => status === "COMPLETED", 1000, "draining finalizer");
    expect(entered).toBe(false);
    validation.release(); await waitFor(() => entered, Boolean);
    const heartbeat = vi.spyOn(service, "heartbeatRun"); scope.defer(() => heartbeat.mockRestore());
    await adapter.complete("LATE", "planner");
    // Advance real background timers without changing the event-loop ordering under test.
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(service.getRun(late.id).status).toBe("RUNNING");
    expect(heartbeat).not.toHaveBeenCalled();
    operation.release(); await exclusive;
    await waitFor(() => service.getRun(late.id).status, status => status === "COMPLETED");
  });

  it("drains an already claimed Integration build without waiting for its own delivery queue", async () => {
    const { runtime, service, adapter, client, repo } = await fixture();
    service.createTask({ id: "A", title: "A" });
    const coding = await client.call<AgentRunRecord>("run.spawn", { taskId: "A" });
    fs.writeFileSync(path.join(coding.worktreePath!, "a.txt"), "a");
    await runGit(coding.worktreePath!, ["add", "a.txt"]); await runGit(coding.worktreePath!, ["commit", "-m", "a"]);
    await adapter.complete("A"); await waitFor(() => service.getRun(coding.id).status, status => status === "COMPLETED");
    const qa = await client.call<QaSubmitOutput>("qa.submit", { taskId: "A" });
    fs.writeFileSync(adapter.requests.find(req => req.runId === qa.agentRun.id)!.env!["ISSUEQ_QA_REPORT_PATH"]!, JSON.stringify({ verdict: "PASSED", summary: "ok" }));
    await adapter.complete("A", "qa"); await waitFor(() => service.getQARun(qa.qaRun.id).status, status => status === "PASSED");
    const creation = gate(); let creating = false;
    const create = WorktreeManager.prototype.create;
    const spy = vi.spyOn(WorktreeManager.prototype, "create").mockImplementationOnce(async function(this: WorktreeManager, options) {
      creating = true; await creation.promise; return create.call(this, options);
    }); scope.defer(() => spy.mockRestore());
    const requested = await client.call<IntegrationRecord>("integration.request", {
      taskId: "A", targetRef: "refs/heads/delivery", ciCommand: [process.execPath, "-e", "process.exit(0)"] });
    await waitFor(() => creating, Boolean);
    const operation = gate(); let entered = false;
    const exclusive = runtime.exclusiveMutation(async () => { entered = true; await operation.promise; });
    scope.defer(async () => { creation.release(); operation.release(); await exclusive; });
    await client.call("daemon.status"); expect(entered).toBe(false);
    creation.release(); await waitFor(() => entered, Boolean);
    expect(service.integrations.get(requested.id).candidate).not.toBeNull();
    operation.release(); await exclusive;
    const checked = await waitFor(() => service.integrations.get(requested.id), record => record.status === "WAITING_APPROVAL");
    await client.call("integration.approve", { integrationId: checked.id, candidateCommit: checked.candidate!.commit,
      validationId: checked.validation!.id, approver: "reviewer" });
    await waitFor(() => service.integrations.get(checked.id).status, status => status === "DELIVERED", 5000, "no self-waiting delivery barrier");
    expect(await getHeadCommit(repo)).toBe(requested.rootCommit);
  });

  it("defers worker-error diagnostics and releases the barrier even when its operation throws", async () => {
    const { runtime, adapter, service, client } = await fixture();
    service.createTask({ id: "ERROR", title: "error" });
    let reject!: (error: Error) => void;
    const done = new Promise<AgentRunResult>((_resolve, rejectResult) => { reject = rejectResult; });
    const spy = vi.spyOn(adapter, "start").mockResolvedValueOnce({ done, cancel: async () => {} });
    scope.defer(() => spy.mockRestore());
    const run = await client.call<AgentRunRecord>("run.spawn", { taskId: "ERROR", role: "planner", createWorktree: false });
    const operation = gate(); let entered = false;
    const exclusive = runtime.exclusiveMutation(async () => { entered = true; await operation.promise; throw new Error("operation failed"); }).catch(error => error as Error);
    scope.defer(async () => { operation.release(); await exclusive; });
    await waitFor(() => entered, Boolean);
    const seq = service.events.getLatestSeq();
    reject(new Error("worker failed"));
    await client.call("daemon.status");
    expect(service.events.getLatestSeq()).toBe(seq);
    expect(service.getRun(run.id).status).toBe("RUNNING");
    operation.release(); expect((await exclusive).message).toBe("operation failed");
    await waitFor(() => service.getRun(run.id).status, status => status === "FAILED");
    expect(service.listDiagnostics()).toContainEqual(expect.objectContaining({ runId: run.id, stage: "worker" }));
    await expect(client.call("task.create", { title: "after barrier" })).resolves.toBeDefined();
  });

  it("waits for an already running watchdog before freezing mutations", async () => {
    const { runtime, client } = await fixture();
    const watchdog = gate(); let checking = false;
    const spy = vi.spyOn(runtime, "checkExpiredLeases").mockImplementationOnce(async () => { checking = true; await watchdog.promise; });
    scope.defer(() => spy.mockRestore());
    await waitFor(() => checking, Boolean);
    const operation = gate(); let entered = false;
    const exclusive = runtime.exclusiveMutation(async () => { entered = true; await operation.promise; });
    scope.defer(async () => { watchdog.release(); operation.release(); await exclusive; });
    await client.call("daemon.status"); expect(entered).toBe(false);
    watchdog.release(); await waitFor(() => entered, Boolean);
    operation.release(); await exclusive;
  });

  it("renews healthy worker leases before resuming watchdog after a long maintenance pause", async () => {
    const { runtime, service, client } = await fixture(150);
    service.createTask({ id: "T", title: "T" });
    const run = await client.call<AgentRunRecord>("run.spawn", { taskId: "T", role: "planner", createWorktree: false });
    const operation = gate(); let entered = false;
    const exclusive = runtime.exclusiveMutation(async () => { entered = true; await operation.promise; });
    scope.defer(async () => { operation.release(); await exclusive; });
    await waitFor(() => entered, Boolean);
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(Date.parse(service.getRun(run.id).leaseExpiresAt!)).toBeLessThan(Date.now());
    operation.release(); await exclusive;
    expect(service.getRun(run.id).status).toBe("RUNNING");
    expect(Date.parse(service.getRun(run.id).leaseExpiresAt!)).toBeGreaterThan(Date.now());
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(service.getRun(run.id).status).toBe("RUNNING");
  });
});
