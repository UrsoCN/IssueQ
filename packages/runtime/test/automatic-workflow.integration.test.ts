import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import { getHeadCommit, runGit } from "@issueq/git";
import type { AgentRunRecord, QARunRecord, TaskRecord, WorkflowStatusOutput } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();

async function setup(options: { alwaysFail?: boolean; inconclusive?: boolean; invalidReport?: boolean; backoffMs?: number; maxWorktrees?: number; requireQaForDependencies?: boolean } = {}) {
  const repo = await createTestGitRepo(scope, "issueq-auto-workflow-");
  const { service } = scope.initWorkspace(repo);
  const config = service.loadConfig();
  fs.writeFileSync(service.paths.configPath, JSON.stringify({ ...config,
    maxWorktrees: options.maxWorktrees ?? 16, maxRetries: 9,
    workflow: { autoQa: true, autoRepair: true, maxRepairAttempts: 2,
      maxQaInfraRetries: 2, retryBackoffMs: options.backoffMs ?? 0 },
  }));
  service.close();
  let qaCount = 0;
  let commitCount = 0;
  const starts: Array<{ role: string; baseCommit: string | null; instructions: string }> = [];
  const adapter = new ControlledAdapter({
    onStart: req => starts.push({ role: req.role, baseCommit: req.baseCommit, instructions: req.instructions }),
    onComplete: async req => {
      if (req.role === "coding" || req.role === "repair") {
        fs.writeFileSync(path.join(req.workspace, "result.txt"), `revision ${++commitCount}\n`);
        await runGit(req.workspace, ["add", "result.txt"]);
        await runGit(req.workspace, ["commit", "-m", `revision ${commitCount}`]);
      } else if (req.role === "qa") {
        qaCount++;
        const verdict = options.inconclusive ? "INCONCLUSIVE" : options.alwaysFail || qaCount === 1 ? "FAILED" : "PASSED";
        fs.writeFileSync(req.env!["ISSUEQ_QA_REPORT_PATH"]!, JSON.stringify(options.invalidReport ? { verdict: "PASSED", defects: [{ message: "" }] } : { verdict,
          summary: verdict === "FAILED" ? "Wrong result" : verdict,
          defects: verdict === "FAILED" ? [{ file: "result.txt", message: "Repair the incorrect revision", suggestion: "Use the expected result" }] : [],
        }));
      }
    },
  });
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters: registry,
    scheduler: { enabled: false, tickIntervalMs: 50, defaultAdapter: "mock", requireQaForDependencies: options.requireQaForDependencies },
  });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  const client = DaemonClient.forRepo(repo);
  await client.call("task.create", { id: "AUTO", title: "Automatic task", acceptanceCriteria: ["result.txt contains the correct revision"] });
  await client.call("scheduler.start");
  await waitFor(() => adapter.requests, requests => requests.some(req => req.role === "coding"));
  return { repo, adapter, starts, client, supervisor, registry };
}

async function nextWorker(adapter: ControlledAdapter, role: "qa" | "repair") {
  return (await waitFor(() => adapter.requests, requests => requests.some(req => req.role === role), 5_000, `automatic ${role}`))
    .find(req => req.role === role)!;
}

describe("automatic QA / Repair workflow", () => {
  it("runs a dependency-gated automatic workflow and makes the downstream consume the repaired upstream", async () => {
    const { adapter, client } = await setup({ requireQaForDependencies: true });
    await client.call("task.create", { id: "DOWN", title: "Downstream", initialStatus: "BACKLOG" });
    await client.call("task.dep.add", { taskId: "DOWN", dependsOnTaskId: "AUTO" });
    await client.call("task.update", { taskId: "DOWN", status: "READY" });
    await adapter.complete("AUTO");
    await nextWorker(adapter, "qa"); await adapter.complete("AUTO", "qa");
    await nextWorker(adapter, "repair");
    expect(adapter.requests.some(req => req.taskId === "DOWN")).toBe(false);
    await adapter.complete("AUTO", "repair");
    await nextWorker(adapter, "qa");
    expect(adapter.requests.some(req => req.taskId === "DOWN")).toBe(false);
    await adapter.complete("AUTO", "qa");
    const downstream = (await waitFor(() => adapter.requests, requests => requests.some(req => req.taskId === "DOWN" && req.role === "coding"))).find(req => req.taskId === "DOWN")!;
    expect(fs.readFileSync(path.join(downstream.workspace, "result.txt"), "utf8")).toBe("revision 2\n");
    await adapter.complete("DOWN");
    await nextWorker(adapter, "qa"); await adapter.complete("DOWN", "qa");
    const done = await waitFor(() => client.call<TaskRecord>("task.get", { taskId: "DOWN" }), task => task.status === "QA_PASSED");
    expect(done).toMatchObject({ result: { valid: true }, automation: { repairAttempts: 0, qaInfraRetries: 0 } });
    expect(await client.call<TaskRecord>("task.get", { taskId: "AUTO" })).toMatchObject({ automation: { repairAttempts: 1 } });
  });

  it("runs Coding -> failed QA -> Repair -> passing QA with current commits and durable defects", async () => {
    const { adapter, client, starts, repo } = await setup();
    await adapter.complete("AUTO");
    const firstQa = await nextWorker(adapter, "qa");
    expect(firstQa.baseCommit).toBe(await getHeadCommit(firstQa.workspace));
    await client.call("scheduler.pause");
    await adapter.complete("AUTO", "qa");
    await waitFor(() => client.call<TaskRecord>("task.get", { taskId: "AUTO" }), task => task.status === "QA_FAILED");
    fs.unlinkSync(firstQa.env!["ISSUEQ_QA_REPORT_PATH"]!);
    await client.call("scheduler.start");
    const repair = await nextWorker(adapter, "repair");
    expect(repair.baseCommit).toBe(firstQa.baseCommit);
    expect(repair.instructions).toContain("Repair the incorrect revision");
    expect(repair.repairInput).toMatchObject({ runId: repair.runId, taskId: "AUTO", targetCommit: firstQa.baseCommit,
      qaReport: { defects: [{ message: "Repair the incorrect revision" }] }, acceptanceCriteria: ["result.txt contains the correct revision"] });
    expect(JSON.parse(fs.readFileSync(repair.env!["ISSUEQ_REPAIR_INPUT_PATH"]!, "utf8"))).toEqual(repair.repairInput);
    await adapter.complete("AUTO", "repair");
    const secondQa = await nextWorker(adapter, "qa");
    expect(secondQa.baseCommit).not.toBe(firstQa.baseCommit);
    await adapter.complete("AUTO", "qa");
    const final = await waitFor(() => client.call<TaskRecord>("task.get", { taskId: "AUTO" }), task => task.status === "QA_PASSED");
    expect(final).toMatchObject({ automation: { repairAttempts: 1, qaInfraRetries: 0 } });
    expect(starts.map(start => start.role)).toEqual(["coding", "qa", "repair", "qa"]);
    expect(await getHeadCommit(repo)).not.toBe(final.headCommit);
  });

  it("bounds Repair cycles even when every Repair successfully creates a commit", async () => {
    const { adapter, client, starts } = await setup({ alwaysFail: true });
    await adapter.complete("AUTO");
    for (let attempt = 0; attempt < 3; attempt++) {
      await nextWorker(adapter, "qa");
      await adapter.complete("AUTO", "qa");
      if (attempt < 2) {
        await nextWorker(adapter, "repair");
        await adapter.complete("AUTO", "repair");
      }
    }
    const task = await waitFor(() => client.call<TaskRecord>("task.get", { taskId: "AUTO" }), task => task.status === "BLOCKED");
    expect(task).toMatchObject({ retryCount: 0, automation: { repairAttempts: 2, blockedReason: "repair_budget_exhausted" } });
    await client.call("scheduler.tick");
    expect(starts.map(start => start.role)).toEqual(["coding", "qa", "repair", "qa", "repair", "qa"]);
    await client.call("scheduler.pause");
    const reset = await client.call<TaskRecord>("task.automation", { taskId: "AUTO", operation: "reset" });
    expect(reset).toMatchObject({ status: "QA_FAILED", automation: { repairAttempts: 0, qaInfraRetries: 0, blockedReason: null } });
    await client.call("scheduler.start");
    await nextWorker(adapter, "repair");
  });

  it("backs off and bounds INCONCLUSIVE QA independently of Repair and execution retries", async () => {
    const { adapter, client, starts } = await setup({ inconclusive: true, backoffMs: 150 });
    await adapter.complete("AUTO");
    await nextWorker(adapter, "qa");
    await adapter.complete("AUTO", "qa");
    await waitFor(() => client.call<QARunRecord[]>("qa.list", { taskId: "AUTO" }), runs => runs.length === 1 && runs[0]!.status === "INCONCLUSIVE");
    await client.call("scheduler.tick");
    expect(starts.filter(start => start.role === "qa")).toHaveLength(1);
    for (let retry = 0; retry < 2; retry++) {
      await nextWorker(adapter, "qa");
      await adapter.complete("AUTO", "qa");
    }
    const task = await waitFor(() => client.call<TaskRecord>("task.get", { taskId: "AUTO" }), task => task.status === "BLOCKED");
    expect(task).toMatchObject({ retryCount: 0, automation: { repairAttempts: 0, qaInfraRetries: 3, blockedReason: "qa_infrastructure_budget_exhausted" } });
    expect(starts.filter(start => start.role === "repair")).toHaveLength(0);
  });

  it("keeps user-cancelled automation paused across restart and resumes only on explicit request", async () => {
    const { adapter, client, repo, supervisor, registry, starts } = await setup();
    await adapter.complete("AUTO");
    const qa = await nextWorker(adapter, "qa");
    const cancelled = await client.call<AgentRunRecord>("run.cancel", { runId: qa.runId });
    expect(cancelled.status).toBe("CANCELLED");
    expect(await client.call<TaskRecord>("task.get", { taskId: "AUTO" })).toMatchObject({ status: "QA_PENDING", automation: { paused: true, qaInfraRetries: 0 } });
    await supervisor.stop();
    const reopened = new SupervisorDaemon({ repoRoot: repo, adapters: registry,
      scheduler: { enabled: true, tickIntervalMs: 50, defaultAdapter: "mock" } });
    scope.defer(() => reopened.stop());
    await reopened.start();
    await client.call("scheduler.tick");
    expect(starts.filter(start => start.role === "qa")).toHaveLength(1);
    await client.call("task.automation", { taskId: "AUTO", operation: "resume" });
    await nextWorker(adapter, "qa");
    expect(starts.filter(start => start.role === "qa")).toHaveLength(2);
  });

  it("resumes gracefully interrupted QA after repeated restarts without spending infrastructure retries", async () => {
    const { adapter, client, repo, supervisor, registry } = await setup();
    await adapter.complete("AUTO");
    await nextWorker(adapter, "qa");
    await supervisor.stop();
    for (let restart = 0; restart < 2; restart++) {
      const reopened = new SupervisorDaemon({ repoRoot: repo, adapters: registry, scheduler: { enabled: true, tickIntervalMs: 50, defaultAdapter: "mock" } });
      scope.defer(() => reopened.stop());
      await reopened.start();
      await nextWorker(adapter, "qa");
      expect(await client.call<TaskRecord>("task.get", { taskId: "AUTO" })).toMatchObject({ automation: { paused: false, qaInfraRetries: 0 } });
      await reopened.stop();
    }
  });

  it("cancels superseded automatic QA without pausing the new commit or spending its retry budget", async () => {
    const { adapter, client, repo } = await setup();
    await adapter.complete("AUTO");
    const oldQa = await nextWorker(adapter, "qa");
    const head = await getHeadCommit(repo);
    await client.call("task.update", { taskId: "AUTO", headCommit: head });
    await waitFor(() => client.call<AgentRunRecord>("run.status", { runId: oldQa.runId }), run => run.status === "CANCELLED");
    const freshQa = await nextWorker(adapter, "qa");
    expect(freshQa.runId).not.toBe(oldQa.runId);
    expect(freshQa.baseCommit).toBe(head);
    expect(await client.call<TaskRecord>("task.get", { taskId: "AUTO" })).toMatchObject({ automation: { paused: false, qaInfraRetries: 0 } });
  });

  it("waits visibly for retained worktree capacity instead of bypassing quotas or spending retries", async () => {
    const { adapter, client, repo, starts } = await setup({ maxWorktrees: 1 });
    await adapter.complete("AUTO");
    await waitFor(() => client.call<TaskRecord>("task.get", { taskId: "AUTO" }), task => task.status === "QA_PENDING");
    await client.call("scheduler.tick");
    const status = await client.call<WorkflowStatusOutput>("workflow.status");
    expect(status.storage.actualWorktrees).toBe(1);
    expect(status.scoreboard.backpressureReasons.some(reason => reason.startsWith("worktree_limit_reached"))).toBe(true);
    expect(status.automation).toContainEqual(expect.objectContaining({ taskId: "AUTO", qaInfraRetries: 0, repairAttempts: 0 }));
    expect(starts.filter(start => start.role === "qa")).toHaveLength(0);
    const file = path.join(repo, ".issueq", "config.json");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), maxWorktrees: 2 }));
    await nextWorker(adapter, "qa");
  });

  it("treats invalid automatic QA reports as infrastructure failures even on exit zero", async () => {
    const { adapter, client } = await setup({ invalidReport: true, backoffMs: 10_000 });
    await adapter.complete("AUTO");
    await nextWorker(adapter, "qa");
    await adapter.complete("AUTO", "qa");
    const qa = await waitFor(() => client.call<QARunRecord[]>("qa.list", { taskId: "AUTO" }), runs => runs[0]?.status !== "RUNNING");
    expect(qa[0]?.reportedVerdict).toBe("INCONCLUSIVE");
    expect(await client.call<TaskRecord>("task.get", { taskId: "AUTO" })).toMatchObject({ status: "QA_PENDING", automation: { qaInfraRetries: 1 } });
  });
});
