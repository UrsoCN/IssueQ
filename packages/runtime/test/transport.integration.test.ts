import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { IssueQService } from "@issueq/core";
import { createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();

function serviceOf(supervisor: SupervisorDaemon): IssueQService {
  return (supervisor as unknown as { service: IssueQService }).service;
}

async function fakeServer(onConnection: (socket: net.Socket) => void) {
  const socketPath = path.join(scope.tempDir("issueq-rpc-"), "rpc.sock");
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    onConnection(socket);
  });
  scope.defer(() => new Promise<void>(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  return new DaemonClient(socketPath);
}

async function daemon() {
  const repo = scope.tempDir("issueq-rpc-daemon-");
  const { service } = scope.initWorkspace(repo);
  service.close();
  const supervisor = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false }, leaseCheckIntervalMs: 25 });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  return supervisor;
}

describe("RPC transport reliability", () => {
  it.each(["end", "destroy"] as const)("fails promptly when daemon disconnects by %s without a response", async mode => {
    const client = await fakeServer(socket => socket.once("data", () => socket[mode]()));
    const started = performance.now();
    await expect(client.call("daemon.status", undefined, 800)).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
    expect(performance.now() - started).toBeLessThan(400);
  });

  it("decodes a response whose UTF-8 code point crosses chunks", async () => {
    const value = "报告🙂正常";
    const client = await fakeServer(socket => socket.once("data", chunk => {
      const { id } = JSON.parse(chunk.toString()) as { id: string };
      const response = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result: value }) + "\n");
      const split = response.indexOf(Buffer.from("🙂")) + 2;
      socket.write(response.subarray(0, split));
      setTimeout(() => socket.end(response.subarray(split)), 20);
    }));
    expect(await client.callRaw("daemon.status")).toBe(value);
  });

  it("rejects a response with a mismatched request ID", async () => {
    const client = await fakeServer(socket => socket.once("data", () => socket.end(JSON.stringify({ jsonrpc: "2.0", id: "wrong", result: true }) + "\n")));
    await expect(client.call("daemon.status")).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("validates typed method results while keeping raw transport explicit", async () => {
    const client = await fakeServer(socket => socket.once("data", chunk => {
      const { id } = JSON.parse(chunk.toString());
      socket.end(JSON.stringify({ jsonrpc: "2.0", id, result: { running: true } }) + "\n");
    }));
    await expect(client.call("daemon.status")).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(await client.callRaw("daemon.status")).toEqual({ running: true });
  });

  it("gives long event waits their server timeout plus transport headroom", async () => {
    const client = new DaemonClient("unused.sock");
    const raw = vi.spyOn(client, "callRaw").mockResolvedValue({ events: [], lastSeq: 0, cursor: null, timedOut: true });
    try {
      await client.call("event.wait", { timeoutMs: 30_000 });
      expect(raw.mock.calls[0]?.[2]).toBe(31_500);
      await client.call("event.wait", { timeoutMs: 30_000 }, 2000);
      expect(raw.mock.calls[1]?.[2]).toBe(2000);
    } finally { raw.mockRestore(); }
  });

  it("decodes split request UTF-8 and accepts several frames on a connection", async () => {
    const supervisor = await daemon();
    const socket = net.createConnection(supervisor.socketPath);
    scope.defer(() => { socket.destroy(); });
    socket.setEncoding("utf8");
    let response = "";
    socket.on("data", chunk => { response += chunk; });
    const title = "任务🙂";
    const request = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "a", method: "task.create", params: { title } }) + "\n");
    const split = request.indexOf(Buffer.from("🙂")) + 1;
    socket.write(request.subarray(0, split));
    await new Promise(resolve => setTimeout(resolve, 20));
    socket.write(request.subarray(split));
    socket.write(JSON.stringify({ jsonrpc: "2.0", id: "b", method: "daemon.status" }) + "\n");
    await waitFor(() => response.split("\n").filter(Boolean), lines => lines.length === 2);
    const created = response.split("\n").filter(Boolean).map(line => JSON.parse(line) as { id: string; result: { title?: string } }).find(frame => frame.id === "a");
    expect(created?.result.title).toBe(title);
  });

  it.each([false, true])("closes an oversized request (newline=%s) without dispatch", async newline => {
    const supervisor = await daemon();
    const socket = net.createConnection(supervisor.socketPath);
    scope.defer(() => { socket.destroy(); });
    socket.on("error", () => {});
    const closed = new Promise<boolean>(resolve => socket.once("close", () => resolve(true)));
    socket.write(JSON.stringify({ jsonrpc: "2.0", id: "large", method: "task.create", params: { title: newline ? "🙂".repeat(270 * 1024) : "x".repeat(1024 * 1024 + 1) } }) + (newline ? "\n" : ""));
    expect(await Promise.race([closed, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 400))])).toBe(true);
    expect(await DaemonClient.forRepo(serviceOf(supervisor).paths.repoRoot).call("task.list")).toEqual([]);
  });

  it("stops with an idle external connection still open", async () => {
    const supervisor = await daemon();
    const socket = net.createConnection(supervisor.socketPath);
    scope.defer(() => { socket.destroy(); });
    await new Promise<void>(resolve => socket.once("connect", resolve));
    const stopping = supervisor.stop();
    const promptly = await Promise.race([stopping.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 400))]);
    socket.destroy(); // Also unblock cleanup on the pre-fix implementation.
    await stopping;
    expect(promptly).toBe(true);
  });

  it("isolates runtime Server errors and diagnostic/log write failures", async () => {
    const supervisor = await daemon();
    const internals = supervisor as unknown as { server: net.Server; checkExpiredLeases(): Promise<void> };
    const append = vi.spyOn(fs, "appendFileSync").mockImplementation(() => { throw new Error("disk full"); });
    const diagnostics = vi.spyOn(serviceOf(supervisor), "recordDiagnostic").mockImplementation(() => { throw new Error("database unavailable"); });
    const watchdog = vi.spyOn(internals, "checkExpiredLeases").mockRejectedValue(new Error("watchdog failed"));
    try {
      expect(() => internals.server.emit("error", new Error("runtime listener failure"))).not.toThrow();
      expect(() => internals.server.emit("error", new Error("second runtime listener failure"))).not.toThrow();
      await waitFor(() => watchdog.mock.calls.length, calls => calls >= 2);
      expect(await new DaemonClient(supervisor.socketPath).call("daemon.status")).toMatchObject({ running: true });
    } finally { watchdog.mockRestore(); diagnostics.mockRestore(); append.mockRestore(); }
  });

  it("contains secondary failures in the Worker completion rejection handler", async () => {
    const supervisor = await daemon();
    const internals = supervisor as unknown as {
      attachCompletionHandler(entry: { runId: string; taskId: string; handle: { done: Promise<never> } }): void;
      handleRunError(): Promise<void>;
    };
    const append = vi.spyOn(fs, "appendFileSync").mockImplementation(() => { throw new Error("disk full"); });
    const diagnostics = vi.spyOn(serviceOf(supervisor), "recordDiagnostic").mockImplementation(() => { throw new Error("database unavailable"); });
    const finalizer = vi.spyOn(internals, "handleRunError").mockRejectedValue(new Error("finalizer failed"));
    try {
      internals.attachCompletionHandler({ runId: "missing", taskId: "missing", handle: { done: Promise.reject(new Error("worker failed")) } });
      await waitFor(() => append.mock.calls.length, calls => calls > 0);
      expect(finalizer).toHaveBeenCalledOnce();
      expect(await new DaemonClient(supervisor.socketPath).call("daemon.status")).toMatchObject({ running: true });
    } finally { finalizer.mockRestore(); diagnostics.mockRestore(); append.mockRestore(); }
  });
});
