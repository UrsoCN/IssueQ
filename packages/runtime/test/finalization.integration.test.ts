import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { captureGitFileHashes, getHeadCommit } from "@issueq/git";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { AgentAdapter, AgentRequest, AgentRunHandle, AgentRunResult } from "@issueq/runtime";
import type { AgentRole, AgentRunRecord, WorkflowStatusOutput } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();

class LateAdapter implements AgentAdapter {
  readonly name = "late";
  readonly capabilities: readonly AgentRole[] = ["prep", "coding", "qa"];
  readonly requests = new Map<string, AgentRequest>();
  private readonly completions = new Map<string, (result: AgentRunResult) => void>();
  async start(request: AgentRequest): Promise<AgentRunHandle> {
    this.requests.set(request.runId, request);
    const done = new Promise<AgentRunResult>((resolve) => { this.completions.set(request.runId, resolve); });
    return { done, cancel: async () => {} };
  }
  finish(runId: string): void {
    const request = this.requests.get(runId)!;
    if (request.role === "prep") fs.writeFileSync(request.env!["ISSUEQ_PREP_MANIFEST_PATH"]!, JSON.stringify({ snapshotId: request.snapshotId, artifacts: [], read_set: [] }));
    this.completions.get(runId)!({ exitCode: 0, summary: "late completion", rawLogPath: "" });
  }
}

async function fixture(adapter: AgentAdapter = new ControlledAdapter({ prepManifestForTask: () => ({}) })) {
  const repo = await createTestGitRepo(scope, "issueq-finalize-");
  const { service } = scope.initWorkspace(repo);
  const adapters = new AdapterRegistry();
  adapters.register(adapter);
  const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters, heartbeatIntervalMs: 10_000,
    leaseCheckIntervalMs: 50, scheduler: { enabled: false } });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  const client = DaemonClient.forRepo(repo);
  const head = (await getHeadCommit(repo))!;
  const snapshot = service.createSnapshot({ gitCommit: head, files: await captureGitFileHashes(repo, head) });
  for (const id of ["A", "B"]) service.createTask({ id, title: id });
  const prepare = (taskId: string) => client.call<AgentRunRecord>("task.prepare", { taskId, adapter: adapter.name, snapshotId: snapshot.id });
  return { service, client, supervisor, snapshot, prepare };
}

describe("Run-owned pins and one-time finalization", () => {
  it("cancels one of two readers exactly once and leaves a resumable task", async () => {
    const adapter = new ControlledAdapter({ prepManifestForTask: () => ({}) });
    const { service, client, snapshot, prepare } = await fixture(adapter);
    const a = await prepare("A");
    const b = await prepare("B");
    expect(service.getSnapshot(snapshot.id).refCount).toBe(2);
    await client.call("run.cancel", { runId: a.id });
    await client.call("run.cancel", { runId: a.id });
    expect(service.getSnapshot(snapshot.id)).toMatchObject({ refCount: 1, gcEligible: false });
    expect(service.getRun(b.id).status).toBe("RUNNING");
    expect(service.getTask("A").status).toBe("BLOCKED");
    await adapter.complete("B", "prep");
    await waitFor(() => service.getTask("B"), (task) => task.status === "ACTION_READY");
    await waitFor(() => service.getSnapshot(snapshot.id), (snap) => snap.refCount === 0);
    service.transitionTask("A", "READY");
    await prepare("A");
  });

  it.each(["cancel", "timeout"])("ignores late completion after %s without releasing another reader", async (mode) => {
    const adapter = new LateAdapter();
    const { service, client, snapshot, prepare } = await fixture(adapter);
    const a = await prepare("A");
    const b = await prepare("B");
    if (mode === "cancel") await client.call("run.cancel", { runId: a.id });
    else {
      service.db.prepare("UPDATE agent_runs SET lease_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00Z", a.id);
      await waitFor(() => service.getRun(a.id), (run) => run.status === "TIMEOUT");
    }
    adapter.finish(a.id);
    await waitFor(() => client.call<WorkflowStatusOutput>("workflow.status"), (status) => status.scoreboard.roles.prep.active === 1);
    expect(service.getSnapshot(snapshot.id)).toMatchObject({ refCount: 1, gcEligible: false });
    expect(service.getRun(a.id).status).toBe(mode === "cancel" ? "CANCELLED" : "TIMEOUT");
    expect(service.getRun(b.id).status).toBe("RUNNING");
    await client.call("run.cancel", { runId: b.id });
    adapter.finish(b.id);
  });

  it("gracefully stops all readers and reopens without stranded execution state", async () => {
    const { service, supervisor, snapshot, prepare } = await fixture();
    await prepare("A");
    await prepare("B");
    await supervisor.stop();
    expect(service.listActiveRuns()).toHaveLength(0);
    expect(service.getSnapshot(snapshot.id).refCount).toBe(0);
    expect(service.listTasks().every((task) => task.status === "BLOCKED")).toBe(true);
  });

  it("settles completion/cancellation races once while another reader remains live", async () => {
    const adapter = new LateAdapter();
    const { service, client, snapshot, prepare } = await fixture(adapter);
    const a = await prepare("A");
    const b = await prepare("B");
    adapter.finish(a.id);
    await Promise.all([client.call("run.cancel", { runId: a.id }), client.call("run.cancel", { runId: a.id })]);
    expect(service.getSnapshot(snapshot.id).refCount).toBe(1);
    const terminalEvents = service.readEvents({ since: 0, limit: 200 }).events
      .filter((event) => event.entityId === a.id && ["RUN_COMPLETED", "RUN_CANCELLED", "RUN_FAILED"].includes(event.type));
    expect(terminalEvents).toHaveLength(1);
    await client.call("run.cancel", { runId: b.id });
    adapter.finish(b.id);
  });
});
