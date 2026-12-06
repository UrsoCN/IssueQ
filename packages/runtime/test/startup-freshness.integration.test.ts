import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as git from "@issueq/git";
import { AdapterRegistry, CliAgentAdapter, DaemonClient, SupervisorDaemon, acquireSingletonLock } from "@issueq/runtime";
import { getStorageStatus } from "../src/maintenance.js";
import type { AgentRunRecord } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
describe("fresh startup inputs", () => {
  it("accepts READY -> ACTION_READY during async adapter startup instead of repeating the transition", async () => {
    const repo = await createTestGitRepo(scope, "issueq-startup-status-");
    const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const adapter = new ControlledAdapter({ onStart: req => { if (req.role === "coding") service.transitionTask("T", "ACTION_READY"); } });
    const adapters = new AdapterRegistry(); adapters.register(adapter);
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
    scope.defer(() => daemon.stop()); await daemon.start();
    const run = await DaemonClient.forRepo(repo).call<AgentRunRecord>("run.spawn", { taskId: "T" });
    expect(run.status).toBe("RUNNING"); expect(service.getTask("T").status).toBe("EXECUTING");
    expect(service.readEvents({ limit: 500, advanceCursor: false }).events.filter(event => event.type === "TASK_STATE_CHANGED" && event.payload["to"] === "ACTION_READY")).toHaveLength(1);
  });

  it("rechecks ACTION_READY -> BLOCKED -> READY during startup before executing", async () => {
    const repo = await createTestGitRepo(scope, "issueq-action-status-");
    const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" }); service.transitionTask("T", "ACTION_READY");
    const adapter = new ControlledAdapter({ onStart: () => { service.transitionTask("T", "BLOCKED"); service.transitionTask("T", "READY"); } });
    const adapters = new AdapterRegistry(); adapters.register(adapter);
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const run = await DaemonClient.forRepo(repo).call<AgentRunRecord>("run.spawn", { taskId: "T" });
    expect(run.status).toBe("RUNNING"); expect(service.getTask("T").status).toBe("EXECUTING");
  });

  it("uses the latest Prep mode after worktree creation and supplies custom adapters the report contract", async () => {
    const repo = await createTestGitRepo(scope, "issueq-prep-status-");
    const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const adapter = new ControlledAdapter(); const adapters = new AdapterRegistry(); adapters.register(adapter);
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const create = git.WorktreeManager.prototype.create;
    const worktree = vi.spyOn(git.WorktreeManager.prototype, "create").mockImplementation(async function (this: git.WorktreeManager, options) {
      const result = await create.call(this, options);
      for (const status of ["PREPARING", "PREPARED", "VALIDATING", "REPREPARING"] as const) service.transitionTask("T", status);
      return result;
    });
    try {
      await DaemonClient.forRepo(repo).call("task.prepare", { taskId: "T" });
      expect(service.getTask("T").status).toBe("REPREPARING");
      expect(adapter.requests[0]!.instructions).toContain(adapter.requests[0]!.env!["ISSUEQ_PREP_MANIFEST_PATH"]!);
      expect(adapter.requests[0]!.instructions).toContain("read-only");
    } finally { worktree.mockRestore(); }
  });

  it("builds Repair instructions from the task reread after asynchronous worktree creation", async () => {
    const repo = await createTestGitRepo(scope, "issueq-repair-status-"); const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "T", title: "T", acceptanceCriteria: ["old"] });
    for (const status of ["ACTION_READY", "EXECUTING", "QA_PENDING", "QA_FAILED"] as const) service.transitionTask("T", status, status === "QA_PENDING" ? { headCommit: (await git.getHeadCommit(repo))! } : {});
    const adapter = new ControlledAdapter(); const adapters = new AdapterRegistry(); adapters.register(adapter);
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const create = git.WorktreeManager.prototype.create;
    const worktree = vi.spyOn(git.WorktreeManager.prototype, "create").mockImplementation(async function (this: git.WorktreeManager, options) {
      const result = await create.call(this, options); service.updateTask({ taskId: "T", acceptanceCriteria: ["current"] }); return result;
    });
    try {
      await DaemonClient.forRepo(repo).call("run.spawn", { taskId: "T", role: "repair" });
      expect(adapter.requests[0]!.repairInput?.acceptanceCriteria).toEqual(["current"]);
    } finally { worktree.mockRestore(); }
  });

  it.each(["coding", "prep"] as const)("refuses a %s worker blocked during activation and cleans the claimed resources", async role => {
    const repo = await createTestGitRepo(scope, "issueq-activation-status-"); const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "T", title: "T" }); let activated = false;
    const controlled = new ControlledAdapter();
    const adapters = new AdapterRegistry(); adapters.register({ name: "mock", capabilities: ["coding", "prep"], start: async req => {
      const handle = await controlled.start(req);
      return { ...handle, activate: async check => { service.transitionTask("T", "BLOCKED"); await check?.(); activated = true; } };
    } });
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const client = DaemonClient.forRepo(repo);
    await expect(client.call(role === "prep" ? "task.prepare" : "run.spawn", { taskId: "T" })).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });
    expect(activated).toBe(false); expect(controlled.requests).toHaveLength(0); expect(service.listActiveRuns()).toHaveLength(0);
    await waitFor(() => fs.readdirSync(service.paths.worktreesDir).length, count => count === 0);
    expect(service.listSnapshots().every(snapshot => snapshot.refCount === 0)).toBe(true);
  });

  it("collects Git files once for a freshly composed Prep input and still rejects an untrusted mapping", async () => {
    const repo = await createTestGitRepo(scope, "issueq-prep-scan-");
    const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const adapter = new ControlledAdapter(); const adapters = new AdapterRegistry(); adapters.register(adapter);
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
    scope.defer(() => daemon.stop()); await daemon.start();
    const capture = vi.spyOn(git, "captureGitFileHashes");
    try {
      await DaemonClient.forRepo(repo).call("task.prepare", { taskId: "T" });
      expect(capture).toHaveBeenCalledTimes(1);
      service.createTask({ id: "BAD", title: "BAD" });
      const invalid = service.createSnapshot({ gitCommit: (await git.getHeadCommit(repo))!, files: { "README.md": "wrong" } });
      await expect(DaemonClient.forRepo(repo).call("task.prepare", { taskId: "BAD", snapshotId: invalid.id })).rejects.toThrow("hashes");
      expect(adapter.requests.some(req => req.taskId === "BAD")).toBe(false);
    } finally { capture.mockRestore(); }
  });

  it("includes Prep guidance in automatically scheduled custom-adapter requests", async () => {
    const repo = await createTestGitRepo(scope, "issueq-auto-prep-guidance-"); const { service } = scope.initWorkspace(repo);
    for (const id of ["U", "T"]) service.createTask({ id, title: id });
    service.addTaskDependency({ taskId: "T", dependsOnTaskId: "U" });
    const adapter = new ControlledAdapter(); const adapters = new AdapterRegistry(); adapters.register(adapter);
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false, speculativePrepEnabled: true, speculativeBudget: 1 } }); scope.defer(() => daemon.stop()); await daemon.start();
    await DaemonClient.forRepo(repo).call("scheduler.tick");
    const request = adapter.requests.find(req => req.taskId === "T" && req.role === "prep")!;
    expect(request).toBeTruthy(); expect(request.instructions).toContain(request.env!["ISSUEQ_PREP_MANIFEST_PATH"]!);
    expect(request.instructions).toContain("read-only");
  });

  it("preserves executable instructions for a command-format Prep adapter", async () => {
    const repo = await createTestGitRepo(scope, "issueq-command-prep-guidance-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const adapter = new ControlledAdapter(); const adapters = new AdapterRegistry();
    adapters.register({ name: adapter.name, capabilities: adapter.capabilities, instructionsFormat: "command", start: req => adapter.start(req) });
    const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    await DaemonClient.forRepo(repo).call("task.prepare", { taskId: "T", instructions: "printf 'report'" });
    expect(adapter.requests[0]!.instructions).toBe("printf 'report'");
  });

  it.each(["stdin", "argv"])("provides Prep and partial Reprepare guidance through %s", async channel => {
    const workspace = scope.tempDir("issueq-prep-prompt-");
    const prep = path.join(workspace, "prep.json"); const partial = path.join(workspace, "partial.json");
    const script = channel === "stdin" ? "const fs=require('node:fs'); console.log(fs.readFileSync(0,'utf8'))" : "console.log(process.argv[1])";
    const adapter = new CliAgentAdapter({ name: "prep-prompt", command: process.execPath,
      args: ["-e", script, ...(channel === "argv" ? ["{{instructions}}"] : [])] });
    const handle = await adapter.start({ runId: "R", taskId: "T", role: "prep", workspace, baseCommit: null, instructions: "analyze", timeoutMs: 3000,
      logPath: path.join(workspace, "run.log"), env: { ISSUEQ_PREP_MANIFEST_PATH: prep, ISSUEQ_REPREPARE_INPUT_PATH: partial } });
    scope.defer(() => handle.cancel()); await handle.done;
    const prompt = fs.readFileSync(path.join(workspace, "run.log"), "utf8");
    expect(prompt).toContain(prep); expect(prompt).toContain(partial);
    expect(prompt).toContain("expectedHeads"); expect(prompt).toContain("invalidKeys");
    expect(prompt).toContain("read-only");
  });
});

describe("bounded polling overhead", () => {
  it("shares storage scans but refreshes capacity immediately and bytes after TTL", async () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-storage-hotpath-"));
    const lstat = vi.spyOn(fs.promises, "lstat"); const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const first = await Promise.all([getStorageStatus(service), getStorageStatus(service)]);
      const reads = lstat.mock.calls.length;
      expect(reads).toBe(2); // One traversal of each empty directory, shared by simultaneous callers.
      fs.mkdirSync(path.join(service.paths.worktreesDir, "retained"));
      fs.writeFileSync(path.join(service.paths.artifactsDir, "new"), "12345");
      expect(await getStorageStatus(service)).toMatchObject({ actualWorktrees: 1, retainedWorktrees: 1, artifactBytes: first[0]!.artifactBytes });
      expect(lstat.mock.calls).toHaveLength(reads);
      clock.mockReturnValue(now + 1100);
      expect((await getStorageStatus(service)).artifactBytes).toBe(5);
      expect(lstat.mock.calls.length).toBeGreaterThan(reads);
      clock.mockReturnValue(now + 2200);
      lstat.mockRejectedValueOnce(Object.assign(new Error("read failed"), { code: "EIO" }));
      await expect(getStorageStatus(service)).rejects.toThrow("read failed");
      expect((await getStorageStatus(service)).artifactBytes).toBe(5); // Failed traversals are not cached.
    } finally { clock.mockRestore(); lstat.mockRestore(); }
  });

  it("backs off on a fresh empty singleton lock and does not steal its owner", () => {
    const repo = scope.tempDir("issueq-lock-backoff-"); const lock = path.join(repo, "lock");
    const owner = { pid: process.pid, instanceId: "owner", startedAt: "now", socketPath: "sock" };
    fs.writeFileSync(lock, "");
    const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => { fs.writeFileSync(lock, JSON.stringify(owner)); return "timed-out"; });
    try {
      expect(() => acquireSingletonLock(lock, { ...owner, instanceId: "contender" })).toThrow("already running");
      expect(wait).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fs.readFileSync(lock, "utf8")).instanceId).toBe("owner");
    } finally { wait.mockRestore(); }
  });
});
