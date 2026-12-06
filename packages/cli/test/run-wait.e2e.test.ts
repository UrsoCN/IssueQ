import { execFile } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
const bin = path.resolve(import.meta.dirname, "../dist/bin.js");
function cli(args: string[]): Promise<string> {
  const pending = new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, [bin, ...args], { timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    scope.defer(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); });
  });
  void pending.catch(() => {});
  return pending;
}
describe("built CLI event-backed run wait", () => {
  it("wakes promptly online even with a ten-second offline polling interval", async () => {
    const repo = scope.tempDir("issueq-cli-event-wait-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const worker = new ControlledAdapter(); const adapters = new AdapterRegistry(); adapters.register(worker);
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const run = await DaemonClient.forRepo(repo).call("run.spawn", { taskId: "T", role: "planner", createWorktree: false });
    const pending = cli(["run", "wait", run.id, "--cwd", repo, "--json", "--interval", "10000", "--timeout", "3000"]);
    await waitFor(() => (daemon as unknown as { eventWaiter: { size: number } }).eventWaiter.size, count => count === 1);
    await worker.complete("T", "planner");
    expect(JSON.parse(await pending)).toMatchObject({ ok: true, data: { id: run.id, status: "COMPLETED" } });
  });

  it("reads an offline terminal result without starting a daemon", async () => {
    const repo = scope.tempDir("issueq-cli-offline-wait-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const run = service.createRunRecord({ taskId: "T", role: "planner", adapter: "mock" }); service.transitionRun(run.id, "CANCELLED");
    expect(JSON.parse(await cli(["run", "wait", run.id, "--cwd", repo, "--json"]))).toMatchObject({ ok: true, data: { status: "CANCELLED" } });
  });
});
