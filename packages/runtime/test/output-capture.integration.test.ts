import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { CliAgentAdapter, ShellAdapter, terminateProcessTree } from "@issueq/runtime";
import { spawnManagedWorker } from "../src/managed-worker.js";
import { createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();

describe("Agent output reliability", () => {
  it("drains managed stdout before exit even when its reader applies backpressure", async () => {
    const workspace = scope.tempDir("issueq-managed-stdout-");
    const journalPath = path.join(workspace, "worker.pid.json");
    const lockPath = path.join(workspace, "owner.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, instanceId: "test-owner" }));
    const env = { ...process.env, ISSUEQ_RUN_ID: "R", ISSUEQ_SUPERVISOR_PID: String(process.pid), ISSUEQ_SUPERVISOR_INSTANCE: "test-owner", ISSUEQ_SUPERVISOR_LOCK: lockPath, ISSUEQ_WORKER_JOURNAL: journalPath, ISSUEQ_DURABLE_STDOUT: "1" };
    const output = "x".repeat(1024 * 1024) + '\n{"summary":"尾部🙂"}\n';
    const { child, activate } = spawnManagedWorker({ runId: "R", taskId: "T", role: "coding", workspace, baseCommit: null, instructions: "work", timeoutMs: 3000, logPath: path.join(workspace, "run.log"), env }, process.execPath, ["-e", `process.stdout.write("x".repeat(1024 * 1024) + ${JSON.stringify('\n{"summary":"尾部🙂"}\n')})`], env, "ignore");
    scope.defer(async () => { if (child.pid) await terminateProcessTree(child.pid, { graceMs: 20 }); });
    let captured = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", chunk => { captured += chunk; });
    child.stdout!.pause();
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    await activate!();
    await waitFor(() => {
      try { return fs.statSync(journalPath + ".stdout").size; } catch { return 0; }
    }, bytes => bytes > 0);
    await new Promise(resolve => setTimeout(resolve, 30));
    child.stdout!.resume();
    await closed;
    expect(captured.length).toBe(output.length);
    expect(crypto.createHash("sha256").update(captured).digest("hex")).toBe(crypto.createHash("sha256").update(output).digest("hex"));
    expect(fs.readFileSync(journalPath + ".stdout", "utf8").endsWith('\n{"summary":"尾部🙂"}\n')).toBe(true);
  });

  it("retains structured tail metadata beyond 256 KiB while logging all stdout", async () => {
    const workspace = scope.tempDir("issueq-long-output-");
    const logPath = path.join(workspace, "run.log");
    const reportPath = path.join(workspace, "qa.json");
    const report = { verdict: "FAILED", summary: "尾部🙂报告", defects: [{ message: "实际错误" }], tokenUsage: { input: 15, output: 6 }, costUsd: 0.004 };
    const adapter = new CliAgentAdapter({ name: "long-json", command: process.execPath,
      args: ["-e", `process.stdout.write("x".repeat(400 * 1024) + "\\n"); setTimeout(() => console.log(${JSON.stringify(JSON.stringify(report))}), 30);`], stdinMode: "none", outputFormat: "json" });
    const handle = await adapter.start({ runId: "R", taskId: "T", role: "qa", workspace, baseCommit: null, instructions: "review", timeoutMs: 3000, logPath, env: { ISSUEQ_QA_REPORT_PATH: reportPath } });
    scope.defer(() => handle.cancel());
    const result = await handle.done;
    expect(result).toMatchObject({ exitCode: 0, summary: report.summary, tokenUsage: report.tokenUsage, costUsd: report.costUsd });
    expect(JSON.parse(fs.readFileSync(reportPath, "utf8"))).toMatchObject({ verdict: "FAILED", summary: report.summary, defects: report.defects });
    expect(fs.statSync(logPath).size).toBeGreaterThan(400 * 1024);
  });

  it.each(["shell", "cli"])("fails safely when the %s log stream cannot be opened", async kind => {
    const workspace = scope.tempDir("issueq-log-errors-");
    const adapter = kind === "shell" ? new ShellAdapter({ argv: [process.execPath, "-e", "setInterval(() => console.log('running'), 10)"], killGraceMs: 20 })
      : new CliAgentAdapter({ name: "log-error", command: process.execPath, args: ["-e", "setInterval(() => console.log('running'), 10)"], stdinMode: "none", killGraceMs: 50 });
    const handle = await adapter.start({ runId: "R", taskId: "T", role: "coding", workspace, baseCommit: null, instructions: "work", timeoutMs: 1000, logPath: workspace });
    scope.defer(() => handle.cancel());
    expect(await handle.done).toMatchObject({ exitCode: 1, summary: expect.stringMatching(/log/i) });
  });

  it("returns a failed result rather than throwing from a QA report write callback", async () => {
    const workspace = scope.tempDir("issueq-qa-write-error-");
    const blocker = path.join(workspace, "not-a-directory");
    fs.writeFileSync(blocker, "blocker");
    const adapter = new CliAgentAdapter({ name: "qa-write-error", command: process.execPath,
      args: ["-e", 'console.log(JSON.stringify({verdict:"FAILED",summary:"failure",tokenUsage:{input:2,output:1}}))'], stdinMode: "none", outputFormat: "json" });
    const handle = await adapter.start({ runId: "R", taskId: "T", role: "qa", workspace, baseCommit: null, instructions: "review", timeoutMs: 1000, logPath: path.join(workspace, "run.log"), env: { ISSUEQ_QA_REPORT_PATH: path.join(blocker, "qa.json") } });
    scope.defer(() => handle.cancel());
    expect(await handle.done).toMatchObject({ exitCode: 1, summary: expect.stringMatching(/report/i), tokenUsage: { input: 2, output: 1 } });
  });
});
