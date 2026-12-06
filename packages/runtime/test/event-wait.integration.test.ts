import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { DaemonClient, EventWaiter, SupervisorDaemon } from "@issueq/runtime";
import { RPC_METHODS, type EventWaitInput } from "@issueq/protocol";
import type { IssueQService } from "@issueq/core";
import { createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
async function fixture() {
  const repo = scope.tempDir("issueq-event-wait-"); const { service } = scope.initWorkspace(repo);
  const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false }, leaseCheckIntervalMs: 60_000 });
  scope.defer(() => daemon.stop()); await daemon.start();
  return { repo, service, daemon, client: DaemonClient.forRepo(repo) };
}
const wait = (client: DaemonClient, input: EventWaitInput) => {
  const pending = client.call("event.wait", input, 1500);
  void pending.catch(() => {}); // A failing setup must not leak an unobserved rejection.
  return pending;
};
const internalService = (daemon: SupervisorDaemon) => (daemon as unknown as { service: IssueQService }).service;
const waiterCount = (daemon: SupervisorDaemon) => (daemon as unknown as { eventWaiter: { size: number } }).eventWaiter.size;

describe("bounded read-only event waiting", () => {
  it("registers a strict, bounded, read-only catalog contract", async () => {
    const entry = RPC_METHODS["event.wait"];
    expect(entry?.readonly).toBe(true);
    for (const input of [{ timeoutMs: -1 }, { timeoutMs: 30_001 }, { since: -1 }, { since: 1.2 }, { limit: 501 }, { types: [] }, { types: ["unknown"] }, { advanceCursor: true }]) {
      expect(entry!.inputSchema.safeParse(input).success).toBe(false);
    }
  });

  it("returns filtered committed events in bounded pages without advancing a cursor", async () => {
    const { client, service } = await fixture(); const since = service.events.getLatestSeq(); service.events.setCursor("observer", since);
    service.createTask({ id: "A", title: "A" }); service.createTask({ id: "B", title: "B" }); service.updateTask({ taskId: "A", title: "updated" });
    const first = await wait(client, { cursor: "observer", types: ["TASK_CREATED"], limit: 1, timeoutMs: 0 });
    expect(first).toMatchObject({ timedOut: false, cursor: "observer", events: [{ entityId: "A" }] });
    const second = await wait(client, { since: first.lastSeq, types: ["TASK_CREATED"], limit: 1, timeoutMs: 0 });
    expect(second.events).toMatchObject([{ entityId: "B" }]);
    const empty = await wait(client, { since: second.lastSeq, types: ["TASK_CREATED"], timeoutMs: 0 });
    expect(empty).toMatchObject({ events: [], timedOut: true, lastSeq: service.events.getLatestSeq() });
    expect(service.events.getCursor("observer")).toBe(since);
    expect(await wait(client, { since, entityType: "task", entityId: "B", timeoutMs: 0 })).toMatchObject({ events: [{ entityId: "B" }] });
  });

  it("wakes all observers on committed writes and ignores rolled-back notifications", async () => {
    const { client, service, daemon } = await fixture(); const since = service.events.getLatestSeq();
    const a = wait(client, { since, types: ["TASK_CREATED"], timeoutMs: 500 });
    const b = wait(client, { since, types: ["TASK_CREATED"], timeoutMs: 500 });
    await waitFor(() => waiterCount(daemon), value => value === 2);
    expect(() => internalService(daemon).db.transaction(() => { internalService(daemon).createTask({ id: "ROLLBACK", title: "rollback" }); throw new Error("rollback"); })()).toThrow("rollback");
    await new Promise(resolve => setTimeout(resolve, 20)); expect(waiterCount(daemon)).toBe(2);
    await client.call("task.create", { id: "COMMIT", title: "commit" });
    for (const result of await Promise.all([a, b])) expect(result).toMatchObject({ timedOut: false, events: [{ entityId: "COMMIT" }] });
    expect(waiterCount(daemon)).toBe(0);
  });

  it("observes writes on a separate SQLite connection and keeps cursor positions fixed per request", async () => {
    const { client, service, daemon } = await fixture(); const since = service.events.getLatestSeq(); service.events.setCursor("shared", since);
    const pending = wait(client, { cursor: "shared", types: ["TASK_CREATED"], timeoutMs: 600 });
    await waitFor(() => waiterCount(daemon), value => value === 1);
    service.events.setCursor("shared", since + 1000); service.createTask({ id: "PEER", title: "peer" });
    expect(await pending).toMatchObject({ events: [{ entityId: "PEER" }], timedOut: false });
    expect(service.events.getCursor("shared")).toBe(since + 1000);
  });

  it("does not lose a write between registration and the first read", async () => {
    const { client, service, daemon } = await fixture(); const since = service.events.getLatestSeq();
    const store = internalService(daemon).events;
    const read = vi.spyOn(store, "readMatching").mockImplementationOnce(input => {
      internalService(daemon).createTask({ id: "RACE", title: "race" });
      return { events: [], lastSeq: input.since };
    });
    try { expect(await wait(client, { since, types: ["TASK_CREATED"], timeoutMs: 500 })).toMatchObject({ events: [{ entityId: "RACE" }], timedOut: false }); }
    finally { read.mockRestore(); }
  });

  it("does not occupy the mutation barrier and permits waiting while it is held", async () => {
    const { client, service, daemon } = await fixture(); const since = service.events.getLatestSeq();
    const pending = wait(client, { since, types: ["TASK_CREATED"], timeoutMs: 80 }); await waitFor(() => waiterCount(daemon), count => count === 1);
    let release!: () => void; let entered = false; const held = new Promise<void>(resolve => { release = resolve; });
    const barrier = (daemon as unknown as { exclusiveMutation<T>(fn: () => Promise<T>): Promise<T> }).exclusiveMutation(async () => { entered = true; await held; });
    try {
      await waitFor(() => entered, value => value);
      expect(await wait(client, { since, timeoutMs: 0 })).toMatchObject({ timedOut: true });
      expect(await pending).toMatchObject({ timedOut: true, events: [] });
      expect(service.events.getLatestSeq()).toBe(since);
    } finally { release(); await barrier; }
  });

  it("cancels disconnected requests and closes outstanding waits on shutdown", async () => {
    const { daemon, service, client } = await fixture(); const since = service.events.getLatestSeq();
    const socket = net.createConnection(daemon.socketPath); scope.defer(() => { socket.destroy(); }); socket.on("error", () => {});
    await new Promise<void>(resolve => socket.once("connect", resolve));
    socket.write(JSON.stringify({ jsonrpc: "2.0", id: "drop", method: "event.wait", params: { since, timeoutMs: 30_000 } }) + "\n");
    await waitFor(() => waiterCount(daemon), value => value === 1); socket.destroy();
    await waitFor(() => waiterCount(daemon), value => value === 0);
    const pending = wait(client, { since, timeoutMs: 30_000 }).catch(error => error);
    await waitFor(() => waiterCount(daemon), value => value === 1); await daemon.stop();
    expect((await pending).code).toBe("DAEMON_UNAVAILABLE"); expect(waiterCount(daemon)).toBe(0);
  });

  it("bounds simultaneous observers and handles already-aborted waits without leaks", async () => {
    const { service } = await fixture(); const since = service.events.getLatestSeq(); const broker = new EventWaiter(service.events, 2); scope.defer(() => broker.close());
    const aborted = new AbortController(); aborted.abort();
    await expect(broker.wait({ since }, aborted.signal)).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" }); expect(broker.size).toBe(0);
    const a = broker.wait({ since }); const b = broker.wait({ since }); void a.catch(() => {}); void b.catch(() => {});
    await expect(broker.wait({ since })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" }); expect(broker.size).toBe(2);
    broker.close(); expect((await Promise.allSettled([a, b])).map(result => result.status)).toEqual(["rejected", "rejected"]); expect(broker.size).toBe(0);
    await expect(broker.wait({ since })).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
  });

  it("gives explicit since precedence and never creates or advances durable cursors", async () => {
    const { client, service } = await fixture(); const since = service.events.getLatestSeq(); service.events.setCursor("ahead", since + 1000);
    service.createTask({ id: "T", title: "T" });
    expect(await wait(client, { since, cursor: "ahead", timeoutMs: 0 })).toMatchObject({ events: [{ entityId: "T" }], cursor: "ahead" });
    expect(service.events.getCursor("ahead")).toBe(since + 1000);
    const count = service.db.prepare("SELECT COUNT(*) AS count FROM event_cursors").get();
    await wait(client, { since: service.events.getLatestSeq(), cursor: "new", timeoutMs: 0 });
    expect(service.db.prepare("SELECT COUNT(*) AS count FROM event_cursors").get()).toEqual(count);
  });

  it("does not rescan per-observer event history on unchanged polling ticks", async () => {
    const { service } = await fixture(); const since = service.events.getLatestSeq(); const broker = new EventWaiter(service.events); scope.defer(() => broker.close());
    const read = vi.spyOn(service.events, "readMatching");
    try {
      const pending = broker.wait({ since, timeoutMs: 1000 }); void pending.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 350));
      expect(read.mock.calls.length).toBeLessThanOrEqual(2);
      broker.close(); await pending.catch(() => {});
    } finally { read.mockRestore(); }
  });
});
