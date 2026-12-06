import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { IssueQService } from "@issueq/core";
import { RPC_METHODS, type RpcHandlers } from "@issueq/protocol";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
async function fixture() {
  const repo = scope.tempDir("issueq-catalog-"); const { service } = scope.initWorkspace(repo);
  const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false }, leaseCheckIntervalMs: 60_000 });
  scope.defer(() => daemon.stop()); await daemon.start();
  return { repo, service, daemon, client: DaemonClient.forRepo(repo) };
}
async function rawRequest(socketPath: string, method: string, params?: unknown): Promise<{ result?: unknown; error?: { data?: { code: string } } }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath); socket.setEncoding("utf8");
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("response timeout")); }, 1500);
    let buffer = "";
    socket.on("error", error => { clearTimeout(timeout); reject(error); });
    socket.once("connect", () => socket.write(JSON.stringify({ jsonrpc: "2.0", id: "raw", method, params }) + "\n"));
    socket.on("data", chunk => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      clearTimeout(timeout); socket.destroy(); resolve(JSON.parse(buffer.split("\n")[0]!));
    });
  });
}

describe("catalog-driven RPC boundary", () => {
  it("implements every catalog method without an independent handler or read-only registry", async () => {
    const { daemon } = await fixture();
    const handlers = (daemon as unknown as { rpcHandlers: RpcHandlers }).rpcHandlers;
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(RPC_METHODS).sort());
  });

  it("validates client inputs before opening a transport and returns post-tick state", async () => {
    const { client } = await fixture();
    const raw = vi.spyOn(client, "callRaw");
    await expect(client.call("run.list", { limit: 0 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(raw).not.toHaveBeenCalled(); raw.mockRestore();
    const tick = await client.call("scheduler.tick");
    expect(tick.state.lastTickAt).not.toBeNull();
    expect(await client.call("scheduler.status")).toEqual(tick.state);
  });

  it("rejects malformed no-argument inputs and unknown methods without effects", async () => {
    const { daemon, service } = await fixture();
    const before = service.readEvents({ advanceCursor: false }).lastSeq;
    expect((await rawRequest(daemon.socketPath, "daemon.status", { unexpected: true })).error?.data?.code).toBe("INVALID_INPUT");
    expect((await rawRequest(daemon.socketPath, "no.such.method")).error?.data?.code).toBe("INVALID_INPUT");
    expect((await rawRequest(daemon.socketPath, "task.create", {})).error?.data?.code).toBe("INVALID_INPUT");
    expect(service.readEvents({ advanceCursor: false }).lastSeq).toBe(before);
  });

  it("validates handler outputs on the server instead of claiming an unchecked result", async () => {
    const { daemon, service } = await fixture(); service.createTask({ id: "T", title: "T" });
    const run = service.createRunRecord({ taskId: "T", role: "planner", adapter: "mock" }); service.transitionRun(run.id, "CANCELLED");
    const internal = daemon as unknown as { service: IssueQService };
    const get = vi.spyOn(internal.service, "getRun").mockReturnValue({ id: run.id } as never);
    try { expect((await rawRequest(daemon.socketPath, "run.status", { runId: run.id })).error?.data?.code).toBe("INTERNAL_ERROR"); }
    finally { get.mockRestore(); }
  });

  it("exposes filtered Runs, nullable Prep and Integration prerequisites as read-only during a mutation barrier", async () => {
    const { daemon, service, client } = await fixture();
    service.createTask({ id: "A", title: "A" });
    const run = service.createRunRecord({ taskId: "A", role: "coding", adapter: "mock" }); service.bindRunInput(run.id, "root");
    service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING"); service.transitionTask("A", "ACTION_READY"); service.transitionTask("A", "EXECUTING");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", outputCommit: "a1", summary: "coded" }); service.applyRunFinalization(run.id);
    const qa = service.createQARun({ taskId: "A", targetCommit: "a1" }); service.transitionQARun(qa.id, "RUNNING"); service.completeQARun(qa.id, { verdict: "PASSED", summary: "Verified" });
    const integration = service.integrations.request({ taskId: "A", ciCommand: ["node", "test.mjs"] }, { rootCommit: "root" });
    for (const id of ["P", "N"]) service.createTask({ id, title: id });
    const snapshot = service.createSnapshot({ gitCommit: "root" }); service.transitionTask("P", "PREPARING"); service.recordPreparedManifest("P", snapshot.id, {});
    let release!: () => void; let entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }); const ready = new Promise<void>(resolve => { entered = resolve; });
    const barrier = (daemon as unknown as { exclusiveMutation<T>(operation: () => Promise<T>): Promise<T> }).exclusiveMutation(async () => { entered(); await held; });
    await ready;
    const before = service.readEvents({ advanceCursor: false }).lastSeq;
    try {
      expect(await client.call("run.list", { taskId: "A", role: "coding", status: "COMPLETED", limit: 1 })).toMatchObject([{ id: run.id }]);
      expect(await client.call("task.preparation.get", { taskId: "P" })).toMatchObject({ taskId: "P", baseSnapshotId: snapshot.id });
      expect(await client.call("task.preparation.get", { taskId: "N" })).toBe(null);
      await expect(client.call("task.preparation.get", { taskId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await client.call("integration.prerequisites", { integrationId: integration.id })).toEqual({ blockers: [], versions: [] });
      await expect(client.call("task.create", { title: "blocked" })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
      expect(service.readEvents({ advanceCursor: false }).lastSeq).toBe(before);
    } finally { release(); await barrier; }
  });
});
