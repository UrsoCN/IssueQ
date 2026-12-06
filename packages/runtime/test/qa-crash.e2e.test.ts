import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DaemonClient, SupervisorDaemon, terminateProcessTree } from "@issueq/runtime";
import { getHeadCommit } from "@issueq/git";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
const runtimeModule = new URL("../dist/index.js", import.meta.url).href;
describe("Durable CLI verdict recovery", () => {
  it("retains a FAILED stdout verdict when killed before the report is written", async () => {
    const repo = await createTestGitRepo(scope, "issueq-qa-crash-");
    const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "A", title: "A" });
    service.transitionTask("A", "ACTION_READY"); service.transitionTask("A", "EXECUTING");
    service.transitionTask("A", "QA_PENDING", { headCommit: (await getHeadCommit(repo))! });
    const control = scope.tempDir("issueq-qa-crash-control-");
    const ready = path.join(control, "ready");
    const script = path.join(control, "daemon.mjs");
    fs.writeFileSync(script, `
      import fs from "node:fs";
      import { SupervisorDaemon, AdapterRegistry, CliAgentAdapter } from ${JSON.stringify(runtimeModule)};
      const adapters = new AdapterRegistry();
      adapters.register(new CliAgentAdapter({ name: "json-review", command: process.execPath,
        args: ["-e", 'process.stdout.write("x".repeat(400 * 1024) + String.fromCharCode(10)); setTimeout(() => console.log(JSON.stringify({verdict:"FAILED",summary:"尾部🙂test failure",defects:[{message:"Durable failure"}],details:{failedTests:1},tokenUsage:{input:15,output:6},costUsd:0.004})), 30)'],
        stdinMode: "none", outputFormat: "json", capabilities: ["qa"] }));
      const daemon = new SupervisorDaemon({ repoRoot: ${JSON.stringify(repo)}, adapters, scheduler: { enabled: false } });
      await daemon.start();
      const exists = fs.existsSync;
      fs.existsSync = function(file) { if (String(file).endsWith(".qa.json")) process.kill(process.pid, "SIGKILL"); return exists(file); };
      fs.writeFileSync(${JSON.stringify(ready)}, "ready");
    `);
    const child = spawn(process.execPath, [script], { stdio: "ignore" });
    scope.defer(async () => { if (child.pid) await terminateProcessTree(child.pid, { preferProcessGroup: false, graceMs: 100 }); });
    await waitFor(() => fs.existsSync(ready), Boolean);
    await DaemonClient.forRepo(repo).call("qa.submit", { taskId: "A", adapter: "json-review", instructions: "review" }, 1000).catch(() => {});
    await waitFor(() => child.signalCode, (signal) => signal === "SIGKILL");
    const qa = service.listQARuns({ taskId: "A" })[0]!;
    const stdoutPath = path.join(service.paths.logsDir, `${qa.agentRunId}.pid.json.stdout`);
    expect(fs.statSync(stdoutPath).size).toBeLessThanOrEqual(256 * 1024);
    expect(fs.readFileSync(stdoutPath, "utf8")).toContain("尾部🙂test failure");
    const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => daemon.stop()); await daemon.start();
    expect(service.getQARun(qa.id)).toMatchObject({ status: "FAILED", reportedVerdict: "FAILED", report: { defects: [{ message: "Durable failure" }], details: { failedTests: 1 } } });
    expect(service.getTask("A").status).toBe("QA_FAILED");
    expect(service.metrics.query({ taskId: "A" }).totals).toMatchObject({ runs: 1, inputTokens: 15, outputTokens: 6, reportedCostUsd: 0.004 });
    expect(service.metrics.query({ taskId: "A" }).totals.completed).toBe(1);
  });
});
