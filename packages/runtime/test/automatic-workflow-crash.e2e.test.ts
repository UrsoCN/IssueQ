import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DaemonClient, SupervisorDaemon, isProcessAlive, terminateProcessTree } from "@issueq/runtime";
import { getHeadCommit } from "@issueq/git";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
const CLI_BIN = path.resolve(import.meta.dirname, "../../cli/dist/bin.js");
describe("automatic QA process recovery", () => {
  it("recovers a real SIGKILL once and resumes unpaused QA using the persisted infrastructure budget", async () => {
    const repo = await createTestGitRepo(scope, "issueq-auto-crash-");
    const { service } = scope.initWorkspace(repo);
    const config = service.loadConfig();
    const marker = path.join(scope.tempDir("issueq-auto-crash-control-"), "executing");
    fs.writeFileSync(service.paths.configPath, JSON.stringify({ ...config,
      scheduler: { ...config.scheduler, enabled: true, tickIntervalMs: 50 },
      workflow: { ...config.workflow, autoQa: true, qaAdapter: "shell", retryBackoffMs: 0,
        qaInstructions: `node -e 'require("fs").writeFileSync(${JSON.stringify(marker)}, "executing")'; sleep 30` },
    }));
    service.createTask({ id: "A", title: "Automatic recovery" });
    service.transitionTask("A", "ACTION_READY"); service.transitionTask("A", "EXECUTING");
    service.transitionTask("A", "QA_PENDING", { headCommit: (await getHeadCommit(repo))! });
    const child = spawn(process.execPath, [CLI_BIN, "daemon", "run", "--cwd", repo], { stdio: "ignore" });
    scope.defer(async () => { if (child.pid && child.exitCode === null && child.signalCode === null) await terminateProcessTree(child.pid, { preferProcessGroup: false, graceMs: 100 }); });
    await waitFor(() => fs.existsSync(marker), Boolean);
    const old = service.listActiveRuns()[0]!;
    expect(old.automatic).toBe(true); expect(old.pid).toBeTruthy();
    child.kill("SIGKILL");
    await waitFor(() => child.signalCode, signal => signal === "SIGKILL");
    const first = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => first.stop()); await first.start();
    expect(service.getTask("A")).toMatchObject({ status: "QA_PENDING", automation: { paused: false, qaInfraRetries: 1 } });
    expect(service.getRun(old.id).status).toBe("FAILED");
    await waitFor(() => isProcessAlive(old.pid!), alive => !alive);
    expect(service.listActiveRuns()).toHaveLength(0);
    expect(fs.existsSync(old.worktreePath!)).toBe(false);
    await first.stop();
    const reopened = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => reopened.stop()); await reopened.start();
    expect(service.getTask("A").automation?.qaInfraRetries).toBe(1);
    const client = DaemonClient.forRepo(repo); await client.call("scheduler.start");
    const current = (await waitFor(() => service.listActiveRuns(), runs => runs.some(run => run.role === "qa" && run.status === "RUNNING")))[0]!;
    expect(current.id).not.toBe(old.id);
    await client.call("run.cancel", { runId: current.id });
    expect(service.getTask("A")).toMatchObject({ automation: { paused: true, qaInfraRetries: 1 } });
  });
});
