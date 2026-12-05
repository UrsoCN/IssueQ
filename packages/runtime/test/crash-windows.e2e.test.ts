import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DaemonClient, SupervisorDaemon, isProcessAlive, terminateProcessTree } from "@issueq/runtime";
import { WorktreeManager } from "@issueq/git";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
const runtimeModule = new URL("../dist/index.js", import.meta.url).href;
const coreModule = new URL("../../core/dist/index.js", import.meta.url).href;
const gitModule = new URL("../../git/dist/index.js", import.meta.url).href;

describe("Real SIGKILL recovery at durable/external windows", () => {
  it.each(["worktree", "process", "pid", "exit", "capture", "terminal", "completion", "task"])("recovers the %s window without duplicate effects or untracked workers", async (point) => {
    const repo = await createTestGitRepo(scope, "issueq-crash-window-");
    const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "A", title: "A", initialStatus: "READY" });
    const files = scope.tempDir("issueq-crash-control-");
    const checkpoint = path.join(files, "checkpoint.json");
    const started = path.join(files, "command-started");
    const ready = path.join(files, "ready");
    const script = path.join(files, "daemon.mjs");
    const source = `
      import fs from "node:fs";
      import { SupervisorDaemon, ShellAdapter } from ${JSON.stringify(runtimeModule)};
      import { IssueQService } from ${JSON.stringify(coreModule)};
      import { WorktreeManager } from ${JSON.stringify(gitModule)};
      const point = ${JSON.stringify(point)};
      let daemon;
      const crash = (runId, pid) => { fs.writeFileSync(${JSON.stringify(checkpoint)}, JSON.stringify({ runId, pid })); process.kill(process.pid, "SIGKILL"); };
      if (point === "worktree") {
        const original = WorktreeManager.prototype.create;
        WorktreeManager.prototype.create = async function(options) { const result = await original.call(this, options); crash(daemon.service.listActiveRuns()[0].id); return result; };
      }
      if (point === "process") {
        const original = ShellAdapter.prototype.start;
        ShellAdapter.prototype.start = async function(request) { const handle = await original.call(this, request); crash(request.runId, handle.pid); return handle; };
      }
      if (point === "pid" || point === "terminal") {
        const original = IssueQService.prototype.transitionRun;
        IssueQService.prototype.transitionRun = function(id, status, patch) { const result = original.call(this, id, status, patch);
          if ((point === "pid" && status === "RUNNING") || (point === "terminal" && status === "COMPLETED")) crash(id, result.pid); return result; };
      }
      if (point === "capture") {
        const original = IssueQService.prototype.stageRunFinalization;
        IssueQService.prototype.stageRunFinalization = function(input) { const result = original.call(this, input); if (input.capturePending && input.outputCommit) crash(input.runId); return result; };
      }
      if (point === "completion") {
        const original = IssueQService.prototype.recordCompletion;
        IssueQService.prototype.recordCompletion = function(input) { const result = original.call(this, input); crash(input.runId); return result; };
      }
      if (point === "task") {
        const original = IssueQService.prototype.transitionTask;
        IssueQService.prototype.transitionTask = function(id, status, options) { const result = original.call(this, id, status, options); if (status === "QA_PENDING") crash(options.extraPayload.runId); return result; };
      }
      daemon = new SupervisorDaemon({ repoRoot: ${JSON.stringify(repo)}, scheduler: { enabled: false } });
      if (point === "exit") daemon.completeRun = async function(entry) { crash(entry.runId); };
      await daemon.start();
      fs.writeFileSync(${JSON.stringify(ready)}, "ready");
    `;
    fs.writeFileSync(script, source);
    const child = spawn(process.execPath, [script], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
    scope.defer(async () => { if (child.pid) await terminateProcessTree(child.pid, { preferProcessGroup: false, graceMs: 100 }); });
    await waitFor(() => fs.existsSync(ready), Boolean, 5000, `child ready: ${stderr}`);
    const instructions = `node -e 'require("fs").writeFileSync(${JSON.stringify(started)}, "started"); require("fs").writeFileSync("result.txt", "result")'; git add result.txt; git commit -m result`;
    const client = DaemonClient.forRepo(repo);
    await client.call(point === "worktree" ? "task.prepare" : "run.spawn",
      point === "worktree" ? { taskId: "A" } : { taskId: "A", adapter: "shell", instructions }, 1000).catch(() => {});
    const evidence = await waitFor(() => fs.existsSync(checkpoint) ? JSON.parse(fs.readFileSync(checkpoint, "utf8")) as { runId: string; pid?: number } : null, (value) => !!value);
    if (evidence!.pid) scope.defer(() => terminateProcessTree(evidence!.pid!, { graceMs: 100 }));
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, Boolean);
    if (evidence!.pid) await waitFor(() => isProcessAlive(evidence!.pid!), (alive) => !alive);
    const early = ["worktree", "process", "pid"].includes(point);
    if (early) expect(fs.existsSync(started)).toBe(false);

    const restored = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => restored.stop());
    await restored.start();
    const run = service.getRun(evidence!.runId);
    expect(service.listActiveRuns()).toHaveLength(0);
    expect(service.listPendingRunFinalizations()).toHaveLength(0);
    expect(service.listSnapshots().every((snapshot) => snapshot.refCount === 0)).toBe(true);
    if (early) {
      expect(run.status).toBe("FAILED");
      expect(service.getTask("A").status).not.toBe("EXECUTING");
      expect(service.listCompletionBuffer()).toHaveLength(0);
      expect(fs.readdirSync(service.paths.worktreesDir)).toHaveLength(0);
      expect(await new WorktreeManager(repo, service.paths.worktreesDir).list()).toHaveLength(1);
    } else {
      expect(run.status).toBe("COMPLETED");
      expect(service.getTask("A")).toMatchObject({ status: "QA_PENDING", headCommit: run.outputCommit });
      expect(service.listCompletionBuffer()).toHaveLength(1);
      expect(service.listSnapshots().filter((snapshot) => snapshot.kind === "task_result")).toHaveLength(1);
    }
    await restored.stop();
    const restarted = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => restarted.stop());
    await restarted.start();
    expect(service.listCompletionBuffer()).toHaveLength(early ? 0 : 1);
    expect(service.listSnapshots().filter((snapshot) => snapshot.kind === "task_result")).toHaveLength(early ? 0 : 1);
  });
});
