import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DaemonClient, SupervisorDaemon, isProcessAlive, terminateProcessTree, ShellAdapter } from "@issueq/runtime";
import type { AgentRunRecord } from "@issueq/protocol";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
function descendantScript(pidFile: string): string {
  return `const fs=require('node:fs'); process.on('SIGTERM',()=>{}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(()=>{},1000);`;
}

describe.skipIf(process.platform !== "linux")("process group cleanup", () => {
  it("terminates a surviving group after its leader has exited", async () => {
    const dir = scope.tempDir("issueq-group-"); const pidFile = path.join(dir, "pid");
    const source = `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e',${JSON.stringify(descendantScript(pidFile))}],{stdio:'ignore'}); child.unref();`;
    const leader = spawn(process.execPath, ["-e", source], { detached: true, stdio: "ignore" });
    scope.defer(() => terminateProcessTree(leader.pid!, { graceMs: 50 }));
    const pid = await waitFor(() => fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : null, Boolean);
    scope.defer(() => { try { process.kill(pid!, "SIGKILL"); } catch { /* Already reaped. */ } });
    await waitFor(() => isProcessAlive(leader.pid!), alive => !alive);
    await terminateProcessTree(leader.pid!, { graceMs: 50 });
    expect(isProcessAlive(pid!)).toBe(false);
  });

  it("does not finish a raw Shell worker until its orphan descendants are stopped", async () => {
    const dir = scope.tempDir("issueq-raw-group-"); const pidFile = path.join(dir, "pid");
    const script = path.join(dir, "worker.cjs");
    fs.writeFileSync(script, `const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e',${JSON.stringify(descendantScript(pidFile))}],{stdio:'ignore'}); child.unref(); setTimeout(()=>process.exit(0),100);`);
    const handle = await new ShellAdapter({ killGraceMs: 50 }).start({ runId: "raw", taskId: "A", role: "coding", workspace: dir, baseCommit: null, instructions: `node ${JSON.stringify(script)}`, timeoutMs: 5000, logPath: path.join(dir, "log") });
    scope.defer(() => terminateProcessTree(handle.pid!, { graceMs: 50 }));
    const pid = await waitFor(() => fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : null, Boolean);
    scope.defer(() => { try { process.kill(pid!, "SIGKILL"); } catch { /* Already stopped. */ } });
    expect((await handle.done).exitCode).toBe(0);
    expect(isProcessAlive(pid!)).toBe(false);
  });

  it("waits for bootstrap escalation when the command leader exits on SIGTERM", async () => {
    const repo = await createTestGitRepo(scope, "issueq-bootstrap-group-");
    const { service } = scope.initWorkspace(repo); service.createTask({ id: "A", title: "A" });
    const controls = scope.tempDir("issueq-group-control-"); const pidFile = path.join(controls, "pid");
    const script = path.join(controls, "worker.cjs");
    fs.writeFileSync(script, `const {spawn}=require('node:child_process'); spawn(process.execPath,['-e',${JSON.stringify(descendantScript(pidFile))}],{stdio:'ignore'}); process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1000);`);
    const supervisor = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => supervisor.stop()); await supervisor.start(); const client = DaemonClient.forRepo(repo);
    const run = await client.call<AgentRunRecord>("run.spawn", { taskId: "A", adapter: "shell", instructions: `exec node ${JSON.stringify(script)}` });
    const pid = await waitFor(() => fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : null, Boolean);
    scope.defer(() => { try { process.kill(pid!, "SIGKILL"); } catch { /* Already stopped. */ } });
    await client.call("run.cancel", { runId: run.id });
    expect(isProcessAlive(pid!)).toBe(false);
    expect(service.getRun(run.id).status).toBe("CANCELLED");
  });
});
