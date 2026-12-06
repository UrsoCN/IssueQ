import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import * as runtime from "@issueq/runtime";
import { IssueQError } from "@issueq/protocol";
import { createTestGitRepo, createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
describe("shared runtime daemon discovery", () => {
  it("detects Git roots and non-Git directories without depending on CLI", async () => {
    const repo = await createTestGitRepo(scope, "issueq-discovery-root-"); const child = path.join(repo, "nested"); fs.mkdirSync(child);
    expect(await runtime.detectWorkspaceRoot(child)).toBe(repo);
    const plain = scope.tempDir("issueq-discovery-plain-"); expect(await runtime.detectWorkspaceRoot(plain)).toBe(plain);
  });

  it("shares simultaneous launches, checks actual readiness and reuses a running daemon", async () => {
    const repo = scope.tempDir("issueq-discovery-launch-"); scope.initWorkspace(repo);
    const daemon = new runtime.SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop());
    const launch = vi.fn(async (root: string) => { expect(root).toBe(repo); await daemon.start(); });
    const clients = await Promise.all([runtime.ensureDaemonRunning(repo, { launch }), runtime.ensureDaemonRunning(repo + "/.", { launch })]);
    expect(launch).toHaveBeenCalledTimes(1);
    for (const client of clients) expect((await client.call("daemon.status")).running).toBe(true);
    expect(await runtime.getRunningDaemonClient(repo)).not.toBe(null);
    await runtime.ensureDaemonRunning(repo, { launch }); expect(launch).toHaveBeenCalledTimes(1);
  });

  it("fails before launch when uninitialized and permits retry after a failed launch", async () => {
    const repo = scope.tempDir("issueq-discovery-retry-"); const launch = vi.fn(async () => { throw new Error("launch failed"); });
    await expect(runtime.ensureDaemonRunning(repo, { launch })).rejects.toMatchObject({ code: "NOT_INITIALIZED" }); expect(launch).not.toHaveBeenCalled();
    scope.initWorkspace(repo);
    await expect(runtime.ensureDaemonRunning(repo, { launch })).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
    const daemon = new runtime.SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop());
    expect((await runtime.ensureDaemonRunning(repo, { launch: () => daemon.start() })).getSocketPath()).toBe(daemon.socketPath);
  });

  it("bounds readiness waiting after a launcher returns without a daemon", async () => {
    const repo = scope.tempDir("issueq-discovery-timeout-"); scope.initWorkspace(repo);
    await expect(runtime.ensureDaemonRunning(repo, { launch: () => {}, timeoutMs: 60, pollIntervalMs: 10, probeTimeoutMs: 10 })).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
    expect(await runtime.getRunningDaemonClient(repo)).toBe(null);
  });

  it("bounds a hanging launcher and permits a later attempt", async () => {
    const repo = scope.tempDir("issueq-discovery-hang-"); scope.initWorkspace(repo);
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const starting = runtime.ensureDaemonRunning(repo, { launch: () => held, timeoutMs: 40, pollIntervalMs: 5, probeTimeoutMs: 5 });
    const outcome = await Promise.race([
      starting.then(() => "ready", error => error.code),
      new Promise<string>(resolve => setTimeout(() => resolve("unbounded"), 180)),
    ]);
    finish(); await starting.catch(() => {});
    expect(outcome).toBe("DAEMON_UNAVAILABLE");
    const daemon = new runtime.SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop());
    await runtime.ensureDaemonRunning(repo, { launch: () => daemon.start() });
  });

  it("does not launch after the readiness probe exhausts the overall deadline", async () => {
    const repo = scope.tempDir("issueq-discovery-deadline-"); scope.initWorkspace(repo);
    const probe = vi.spyOn(runtime.DaemonClient.prototype, "call").mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
      throw new IssueQError("DAEMON_UNAVAILABLE", "unreachable");
    });
    const launch = vi.fn();
    try {
      await expect(runtime.ensureDaemonRunning(repo, { launch, timeoutMs: 20 })).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
      expect(launch).not.toHaveBeenCalled();
    } finally { probe.mockRestore(); }
  });

  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])("rejects invalid timing %s before launch", async value => {
    const repo = scope.tempDir("issueq-discovery-timing-"); scope.initWorkspace(repo); const launch = vi.fn();
    for (const name of ["timeoutMs", "pollIntervalMs", "probeTimeoutMs"] as const) {
      await expect(runtime.ensureDaemonRunning(repo, { launch, [name]: value })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(launch).not.toHaveBeenCalled();
  });

  it("shares a launch across a symlink workspace alias", async () => {
    const repo = scope.tempDir("issueq-discovery-canonical-"); scope.initWorkspace(repo);
    const alias = path.join(scope.tempDir("issueq-discovery-alias-"), "repo"); fs.symlinkSync(repo, alias);
    const daemon = new runtime.SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop());
    const launch = vi.fn(() => daemon.start());
    await Promise.all([runtime.ensureDaemonRunning(repo, { launch }), runtime.ensureDaemonRunning(alias, { launch })]);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("discovers an existing alias-root daemon via persisted long-socket metadata", async () => {
    const repo = scope.tempDir("issueq-discovery-existing-"); scope.initWorkspace(repo);
    const parent = scope.tempDir("issueq-discovery-long-alias-");
    const alias = path.join(parent, "alias".repeat(25)); fs.symlinkSync(repo, alias);
    const daemon = new runtime.SupervisorDaemon({ repoRoot: alias, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    expect(daemon.socketPath.startsWith(parent)).toBe(false);
    const launch = vi.fn();
    const client = await runtime.ensureDaemonRunning(repo, { launch });
    expect(client.getSocketPath()).toBe(daemon.socketPath); expect(launch).not.toHaveBeenCalled();
    expect((await client.call("daemon.status")).pid).toBe(process.pid);
  });

  it("shares failed launches and retries after cooperative timeout without killing a late daemon", async () => {
    const repo = scope.tempDir("issueq-discovery-shared-fail-"); scope.initWorkspace(repo);
    let signal: AbortSignal | undefined; let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const launch = vi.fn((_root: string, abort: AbortSignal) => { signal = abort; return held; });
    const attempts = await Promise.allSettled([
      runtime.ensureDaemonRunning(repo, { launch, timeoutMs: 40 }),
      runtime.ensureDaemonRunning(repo, { launch, timeoutMs: 8000 }),
    ]);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(attempts.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(signal?.aborted).toBe(true);
    const daemon = new runtime.SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    release();
    const retry = vi.fn();
    const client = await runtime.ensureDaemonRunning(repo, { launch: retry });
    expect(retry).not.toHaveBeenCalled(); expect((await client.call("daemon.status")).running).toBe(true);
  });

  it("does not launch over a reachable socket with a malformed contract", async () => {
    const repo = scope.tempDir("issueq-discovery-malformed-"); const { service } = scope.initWorkspace(repo);
    const sockets = new Set<net.Socket>();
    const server = net.createServer(socket => { sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket)); socket.on("data", data => {
      const { id } = JSON.parse(data.toString()); socket.end(JSON.stringify({ jsonrpc: "2.0", id, result: "not daemon status" }) + "\n");
    }); });
    scope.defer(() => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
    await new Promise<void>(resolve => server.listen(service.paths.socketPath, resolve));
    const launch = vi.fn();
    await expect(runtime.ensureDaemonRunning(repo, { launch })).rejects.toMatchObject({ code: "INTERNAL_ERROR" }); expect(launch).not.toHaveBeenCalled();
  });
});
