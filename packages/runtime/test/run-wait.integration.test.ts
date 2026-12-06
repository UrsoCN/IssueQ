import { describe, expect, it, vi } from "vitest";
import * as runtime from "@issueq/runtime";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
describe("event-backed run waiting", () => {
  it("uses one discovery and event waits without repeated status/probe RPCs", async () => {
    const repo = scope.tempDir("issueq-run-wait-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const controlled = new ControlledAdapter(); const adapters = new runtime.AdapterRegistry(); adapters.register(controlled);
    const daemon = new runtime.SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const run = await runtime.DaemonClient.forRepo(repo).call("run.spawn", { taskId: "T", role: "planner", createWorktree: false });
    const raw = vi.spyOn(runtime.DaemonClient.prototype, "callRaw");
    try {
      const waiting = runtime.waitForRun(repo, { runId: run.id, timeoutMs: 2000, pollIntervalMs: 10_000 });
      void waiting.catch(() => {});
      await waitFor(() => raw.mock.calls.some(call => call[0] === "event.wait"), value => value);
      await controlled.complete("T", "planner");
      expect(await waiting).toMatchObject({ id: run.id, status: "COMPLETED" });
      expect(raw.mock.calls.filter(call => call[0] === "daemon.status")).toHaveLength(1);
      expect(raw.mock.calls.filter(call => call[0] === "run.status")).toHaveLength(0);
      expect(raw.mock.calls.filter(call => call[0] === "event.wait")).toHaveLength(1);
    } finally { raw.mockRestore(); }
  });

  it("returns offline terminal Runs without any discovery or cursor mutation", async () => {
    const repo = scope.tempDir("issueq-run-wait-offline-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const run = service.createRunRecord({ taskId: "T", role: "planner", adapter: "mock" }); service.transitionRun(run.id, "CANCELLED");
    const raw = vi.spyOn(runtime.DaemonClient.prototype, "callRaw");
    try {
      expect(await runtime.waitForRun(repo, { runId: run.id })).toMatchObject({ status: "CANCELLED" });
      expect(raw).not.toHaveBeenCalled(); expect(service.db.prepare("SELECT COUNT(*) AS count FROM event_cursors").get()).toEqual({ count: 0 });
    } finally { raw.mockRestore(); }
  });

  it("bounds offline polling and does not cancel the Run when wait times out", async () => {
    const repo = scope.tempDir("issueq-run-wait-timeout-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const run = service.createRunRecord({ taskId: "T", role: "planner", adapter: "mock" });
    const started = performance.now();
    await expect(runtime.waitForRun(repo, { runId: run.id, timeoutMs: 100, pollIntervalMs: 10_000 })).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(performance.now() - started).toBeLessThan(400); expect(service.getRun(run.id).status).toBe("CREATED");
  });

  it("falls back to durable state when the daemon disconnects an active wait", async () => {
    const repo = scope.tempDir("issueq-run-wait-disconnect-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const controlled = new ControlledAdapter(); const adapters = new runtime.AdapterRegistry(); adapters.register(controlled);
    const daemon = new runtime.SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const run = await runtime.DaemonClient.forRepo(repo).call("run.spawn", { taskId: "T", role: "planner", createWorktree: false });
    const waiting = runtime.waitForRun(repo, { runId: run.id, timeoutMs: 1000, pollIntervalMs: 20 }); void waiting.catch(() => {});
    await waitFor(() => (daemon as unknown as { eventWaiter: { size: number } }).eventWaiter.size, count => count === 1);
    await daemon.stop();
    expect(await waiting).toMatchObject({ id: run.id, status: "CANCELLED" });
    expect(await runtime.getRunningDaemonClient(repo)).toBeNull();
  });
});
