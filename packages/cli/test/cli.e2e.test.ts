import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { getHeadCommit, resolveRef, runGit } from "@issueq/git";
import type { AgentRunRecord, ArtifactRecord, DaemonStatusOutput, EventReadOutput, QARunRecord, QaSubmitOutput, ResponseEnvelope, SchedulerStateOutput, SnapshotRecord, TaskDependencyCheckOutput, TaskDependencyRecord, TaskRecord, TaskValidationOutput, WorkflowInitOutput, WorkflowStatusOutput } from "@issueq/protocol";
import { isProcessAlive } from "@issueq/runtime";
import type { WorkflowMetricsOutput } from "@issueq/protocol";

const execFileAsync = promisify(execFile);
const CLI_BIN = path.resolve(import.meta.dirname, "..", "dist", "bin.js");

const scope = createTestScope();

async function runCliJson<T>(
  args: string[],
  options: { expectFailure?: boolean } = {},
): Promise<{ exitCode: number; body: ResponseEnvelope<T> }> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 15_000,
    });
    const parsed = JSON.parse(stdout.trim()) as ResponseEnvelope<T>;
    return { exitCode: 0, body: parsed };
  } catch (err) {
    const e = err as {
      code?: number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    if (!options.expectFailure) {
      throw new Error(
        `CLI failed unexpectedly (args=${JSON.stringify(args)}, code=${e.code}): stdout=${e.stdout ?? ""} stderr=${e.stderr ?? ""}`,
      );
    }
    const parsed = JSON.parse((e.stdout ?? "").trim()) as ResponseEnvelope<T>;
    return { exitCode: typeof e.code === "number" ? e.code : 1, body: parsed };
  }
}

async function makeTempGitRepo(): Promise<string> {
  const dir = await createTestGitRepo(scope, "issueq-cli-e2e-");
  scope.defer(() => stopTestDaemon(dir));
  return dir;
}

async function stopTestDaemon(repo: string): Promise<void> {
  const pidPath = path.join(repo, ".issueq", "supervisor.pid");
  if (!fs.existsSync(pidPath)) return;
  const { pid } = JSON.parse(fs.readFileSync(pidPath, "utf8")) as { pid: number };
  if (!isProcessAlive(pid)) return;
  try {
    await runCliJson(["daemon", "stop", "--cwd", repo, "--json"], {
      expectFailure: true,
    });
  } finally {
    await waitFor(() => isProcessAlive(pid), (alive) => !alive, 5_000, `test daemon ${pid} to exit`);
  }
}

describe("@issueq/cli cross-process E2E", () => {
  it("reports persistent measured usage and resources consistently through online and offline metrics", async () => {
    const repo = await makeTempGitRepo();
    await runCliJson(["init", "--cwd", repo, "--json"]);
    const empty = await runCliJson<WorkflowMetricsOutput>(["metrics", "--cwd", repo, "--json"]);
    expect(empty.body.ok && empty.body.data.totals.runs).toBe(0);
    const configPath = path.join(repo, ".issueq", "config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    config["cliAdapters"] = [{ name: "telemetry", command: process.execPath, args: ["-e", 'const fs=require("fs"),cp=require("child_process");fs.writeFileSync("measured.txt","ok");cp.execFileSync("git",["add","measured.txt"]);cp.execFileSync("git",["commit","-m","measured"]);console.log(JSON.stringify({tokenUsage:{input:12,output:7},costUsd:0.025}));'], outputFormat: "json" }];
    fs.writeFileSync(configPath, JSON.stringify(config));
    await runCliJson(["task", "create", "--id", "T", "--title", "T", "--cwd", repo, "--json"]);
    const spawned = await runCliJson<AgentRunRecord>(["run", "spawn", "--task", "T", "--adapter", "telemetry", "--cwd", repo, "--json"]);
    if (!spawned.body.ok) throw new Error("Run did not start");
    await runCliJson(["run", "wait", spawned.body.data.id, "--cwd", repo, "--json"]);
    const online = await runCliJson<WorkflowMetricsOutput>(["metrics", "--task", "T", "--cwd", repo, "--json"]);
    if (!online.body.ok) throw new Error("Metrics failed");
    expect(online.body.data.totals).toMatchObject({ completed: 1, inputTokens: 12, outputTokens: 7, reportedCostUsd: 0.025, usageMissingRuns: 0 });
    expect(online.body.data.peaks.sampledWorktrees).toBeGreaterThanOrEqual(1);
    await stopTestDaemon(repo);
    const offline = await runCliJson<WorkflowMetricsOutput>(["metrics", "--task", "T", "--cwd", repo, "--json"]);
    expect(offline.body.ok && offline.body.data.totals).toEqual(online.body.data.totals);
    expect(offline.body.ok && offline.body.data.peaks).toEqual(online.body.data.peaks);
  });
  it("persists integration requests and exposes source-bound online and offline status", async () => {
    const repo = await makeTempGitRepo();
    const run = (args: string[], expectFailure = false) => runCliJson([...args, "--cwd", repo, "--json"], { expectFailure });
    await run(["init"]);
    await run(["task", "create", "--id", "INTEGRATE", "--title", "Integration"]);
    const spawned = await run(["run", "spawn", "--task", "INTEGRATE", "--adapter", "shell", "--instructions", "echo output > output.txt; git add output.txt; git commit -m output"]);
    if (!spawned.body.ok) throw new Error("worker failed");
    await run(["run", "wait", (spawned.body.data as AgentRunRecord).id, "--timeout", "5000"]);
    const qa = await run(["qa", "submit", "INTEGRATE"]);
    if (!qa.body.ok) throw new Error("QA failed");
    await run(["run", "wait", (qa.body.data as QaSubmitOutput).agentRun.id, "--timeout", "5000"]);
    expect((await run(["integration", "request", "INTEGRATE"], true)).body).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    const args = ["integration", "request", "INTEGRATE", "--ci-command", '["node","-e","process.exit(0)"]', "--idempotency-key", "integration-e2e"];
    const response = await run(args);
    expect(response.body).toMatchObject({ ok: true, data: { taskId: "INTEGRATE", targetRef: "refs/heads/issueq/integration" } });
    if (!response.body.ok) throw new Error("request failed");
    const integrationId = (response.body.data as { id: string }).id;
    expect((await run(args)).body).toMatchObject({ ok: true, data: { id: integrationId } });
    expect((await run(["integration", "status", integrationId])).body).toMatchObject({ ok: true, data: { id: integrationId } });
    expect((await run(["integration", "list", "--task", "INTEGRATE"])).body).toMatchObject({ ok: true, data: [{ id: integrationId }] });
    expect((await run(["status"])).body).toMatchObject({ ok: true, data: { integrations: [{ id: integrationId }] } });
    await stopTestDaemon(repo);
    expect((await run(["integration", "status", integrationId])).body).toMatchObject({ ok: true, data: { id: integrationId } });
    expect((await run(["status"])).body).toMatchObject({ ok: true, data: { daemon: { running: false }, integrations: [{ id: integrationId }] } });
  });

  it("exposes invalid results and explicit task redo through the built CLI", async () => {
    const repo = await makeTempGitRepo();
    const run = (args: string[]) => runCliJson([...args, "--cwd", repo, "--json"]);
    await run(["init"]);
    for (const id of ["A", "B"]) await run(["task", "create", "--id", id, "--title", id]);
    await run(["task", "dep", "add", "B", "--on", "A"]);
    const work = async (taskId: string) => {
      const response = await runCliJson<AgentRunRecord>(["run", "spawn", "--task", taskId, "--adapter", "shell", "--instructions",
        `echo result > ${taskId.toLowerCase()}.txt; git add ${taskId.toLowerCase()}.txt; git commit -m result`, "--cwd", repo, "--json"]);
      if (!response.body.ok) throw new Error("Worker launch failed");
      await run(["run", "wait", response.body.data.id, "--timeout", "5000"]);
    };
    await work("A"); await work("B");
    await run(["task", "dep", "remove", "B", "--on", "A", "--stage", "action"]);
    expect((await run(["task", "get", "B"])).body).toMatchObject({ ok: true, data: { status: "BLOCKED", result: { valid: false, reason: "dependency_edges_changed" } } });
    expect((await run(["task", "redo", "B"])).body).toMatchObject({ ok: true, data: { status: "READY", headCommit: null, result: { valid: true, runId: null } } });
    await work("B");
    expect((await run(["task", "get", "B"])).body).toMatchObject({ ok: true, data: { status: "QA_PENDING", result: { valid: true } } });
  });

  it("persists Task automation controls and exposes them in online and offline status", async () => {
    const repo = await makeTempGitRepo();
    const run = (args: string[]) => runCliJson([...args, "--cwd", repo, "--json"]);
    await run(["init"]);
    await run(["task", "create", "--id", "CONTROL", "--title", "Control task"]);
    expect((await run(["task", "automation", "CONTROL", "pause"])).body).toMatchObject({ ok: true, data: { automation: { paused: true } } });
    expect((await run(["status"])).body).toMatchObject({ ok: true, data: { automation: [{ taskId: "CONTROL", paused: true, repairAttempts: 0, qaInfraRetries: 0, nextAttemptAt: null, blockedReason: null }] } });
    await run(["daemon", "stop"]);
    expect((await run(["status"])).body).toMatchObject({ ok: true, data: { daemon: { running: false }, automation: [{ taskId: "CONTROL", paused: true }] } });
    expect((await run(["task", "automation", "CONTROL", "resume"])).body).toMatchObject({ ok: true, data: { automation: { paused: false } } });
  });

  it("exposes validated offline/online configuration and GC preview/apply through the CLI", async () => {
    const repo = await makeTempGitRepo();
    const run = (args: string[], expectFailure = false) => runCliJson([...args, "--cwd", repo, "--json"], { expectFailure });
    await run(["init"]);
    expect((await run(["config", "show"])).body).toMatchObject({ ok: true, data: { restartRequired: false, effective: { maxWorktrees: 8 } } });
    expect((await run(["gc"])).body).toMatchObject({ ok: true, data: { apply: false, candidates: [], removed: [] } });
    expect((await run(["gc", "--apply"])).body).toMatchObject({ ok: true, data: { apply: true, removed: [] } });
    expect((await run(["status"])).body).toMatchObject({ ok: true, data: { storage: { actualWorktrees: 0 }, diagnostics: [] } });
    const file = path.join(repo, ".issueq", "config.json"); const config = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(config) as Record<string, unknown>, maxWorktrees: -1 }));
    expect((await run(["config", "validate"], true)).body).toMatchObject({ ok: false, error: { code: "INVALID_INPUT" } });
    fs.writeFileSync(file, config);
    expect((await run(["config", "validate"])).body).toMatchObject({ ok: true, data: { valid: true } });
  });
  it("runs init -> task create -> async run spawn -> client exit -> run wait -> commit capture -> QA PASSED/FAILED -> event read", async () => {
    const repo = await makeTempGitRepo();
    const baseCommit = await getHeadCommit(repo);

    // 1. init
    const initRes = await runCliJson<WorkflowInitOutput>([
      "init",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(initRes.exitCode).toBe(0);
    expect(initRes.body.ok).toBe(true);
    if (!initRes.body.ok) return;
    expect(initRes.body.data.alreadyInitialized).toBe(false);
    expect(initRes.body.data.headCommit).toBe(baseCommit);

    // 2. task create
    const taskRes = await runCliJson<TaskRecord>([
      "task",
      "create",
      "--cwd",
      repo,
      "--title",
      "Add greeting module",
      "--description",
      "Create greet.txt and commit in isolated worktree",
      "--criteria",
      "greet.txt exists in output commit",
      "--json",
    ]);
    expect(taskRes.body.ok).toBe(true);
    if (!taskRes.body.ok) return;
    const taskId = taskRes.body.data.id;
    expect(taskRes.body.data.status).toBe("READY");

    // 3. run spawn (auto-starts detached daemon and returns immediately while worker runs)
    const spawnRes = await runCliJson<AgentRunRecord>([
      "run",
      "spawn",
      "--cwd",
      repo,
      "--task",
      taskId,
      "--role",
      "coding",
      "--adapter",
      "shell",
      "--instructions",
      'sleep 0.25 && echo "hello from worker" > greet.txt && git add greet.txt && git commit -m "feat: add greet.txt"',
      "--json",
    ]);
    expect(spawnRes.body.ok).toBe(true);
    if (!spawnRes.body.ok) return;
    const codingRunId = spawnRes.body.data.id;
    expect(spawnRes.body.data.status).toBe("RUNNING");
    expect(spawnRes.body.data.worktreePath).not.toBe(repo);

    // CLI process above has already exited; daemon & worker continue in background!
    // 4. run wait
    const waitRes = await runCliJson<AgentRunRecord>([
      "run",
      "wait",
      codingRunId,
      "--cwd",
      repo,
      "--timeout",
      "10000",
      "--json",
    ]);
    expect(waitRes.body.ok).toBe(true);
    if (!waitRes.body.ok) return;
    expect(waitRes.body.data.status).toBe("COMPLETED");
    const outputCommit = waitRes.body.data.outputCommit;
    expect(outputCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(outputCommit).not.toBe(baseCommit);

    // Verify Git Ref anchoring
    expect(await resolveRef(repo, `refs/issueq/runs/${codingRunId}`)).toBe(
      outputCommit,
    );
    expect(await resolveRef(repo, `refs/issueq/tasks/${taskId}`)).toBe(
      outputCommit,
    );

    // 5. task get -> QA_PENDING with captured headCommit
    const taskAfterCoding = await runCliJson<TaskRecord>([
      "task",
      "get",
      taskId,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(taskAfterCoding.body.ok).toBe(true);
    if (!taskAfterCoding.body.ok) return;
    expect(taskAfterCoding.body.data.status).toBe("QA_PENDING");
    expect(taskAfterCoding.body.data.headCommit).toBe(outputCommit);

    // 6. qa submit -> PASSED via structured QA report
    const qaPassSubmit = await runCliJson<QaSubmitOutput>([
      "qa",
      "submit",
      taskId,
      "--cwd",
      repo,
      "--adapter",
      "shell",
      "--instructions",
      'test -f greet.txt && node -e \'const fs=require("node:fs"); fs.writeFileSync(process.env.ISSUEQ_QA_REPORT_PATH, JSON.stringify({ verdict: "PASSED", summary: "greet.txt present and valid" }));\'',
      "--json",
    ]);
    expect(qaPassSubmit.body.ok).toBe(true);
    if (!qaPassSubmit.body.ok) return;
    const qaPassId = qaPassSubmit.body.data.qaRun.id;
    const qaPassAgentRunId = qaPassSubmit.body.data.agentRun.id;

    await runCliJson<AgentRunRecord>([
      "run",
      "wait",
      qaPassAgentRunId,
      "--cwd",
      repo,
      "--timeout",
      "10000",
      "--json",
    ]);

    const qaPassStatus = await runCliJson<QARunRecord>([
      "qa",
      "status",
      qaPassId,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(qaPassStatus.body.ok).toBe(true);
    if (!qaPassStatus.body.ok) return;
    expect(qaPassStatus.body.data.status).toBe("PASSED");

    const taskAfterQaPass = await runCliJson<TaskRecord>([
      "task",
      "get",
      taskId,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(taskAfterQaPass.body.ok).toBe(true);
    if (!taskAfterQaPass.body.ok) return;
    expect(taskAfterQaPass.body.data.status).toBe("QA_PASSED");

    // 7. Second task to verify QA FAILED path
    const task2Res = await runCliJson<TaskRecord>([
      "task",
      "create",
      "--cwd",
      repo,
      "--title",
      "Task with failing QA",
      "--json",
    ]);
    expect(task2Res.body.ok).toBe(true);
    if (!task2Res.body.ok) return;
    const task2Id = task2Res.body.data.id;

    const spawn2 = await runCliJson<AgentRunRecord>([
      "run",
      "spawn",
      "--cwd",
      repo,
      "--task",
      task2Id,
      "--adapter",
      "shell",
      "--instructions",
      'echo "buggy" > buggy.txt && git add buggy.txt && git commit -m "feat: buggy"',
      "--json",
    ]);
    expect(spawn2.body.ok).toBe(true);
    if (!spawn2.body.ok) return;
    await runCliJson<AgentRunRecord>([
      "run",
      "wait",
      spawn2.body.data.id,
      "--cwd",
      repo,
      "--timeout",
      "10000",
      "--json",
    ]);

    const qaFailSubmit = await runCliJson<QaSubmitOutput>([
      "qa",
      "submit",
      task2Id,
      "--cwd",
      repo,
      "--adapter",
      "shell",
      "--instructions",
      "echo 'tests failed' >&2 && exit 1",
      "--json",
    ]);
    expect(qaFailSubmit.body.ok).toBe(true);
    if (!qaFailSubmit.body.ok) return;

    await runCliJson<AgentRunRecord>([
      "run",
      "wait",
      qaFailSubmit.body.data.agentRun.id,
      "--cwd",
      repo,
      "--timeout",
      "10000",
      "--json",
    ]);

    const qaFailStatus = await runCliJson<QARunRecord>([
      "qa",
      "status",
      qaFailSubmit.body.data.qaRun.id,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(qaFailStatus.body.ok).toBe(true);
    if (!qaFailStatus.body.ok) return;
    expect(qaFailStatus.body.data.status).toBe("FAILED");

    const task2AfterQa = await runCliJson<TaskRecord>([
      "task",
      "get",
      task2Id,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(task2AfterQa.body.ok).toBe(true);
    if (!task2AfterQa.body.ok) return;
    expect(task2AfterQa.body.data.status).toBe("QA_FAILED");

    // 8. event read with named cursor captures full lifecycle
    const eventsRes = await runCliJson<EventReadOutput>([
      "event",
      "read",
      "--cwd",
      repo,
      "--cursor",
      "e2e-consumer",
      "--limit",
      "100",
      "--json",
    ]);
    expect(eventsRes.body.ok).toBe(true);
    if (!eventsRes.body.ok) return;
    const types = eventsRes.body.data.events.map((e) => e.type);
    expect(types).toContain("WORKFLOW_INITIALIZED");
    expect(types).toContain("TASK_CREATED");
    expect(types).toContain("RUN_CREATED");
    expect(types).toContain("RUN_STARTED");
    expect(types).toContain("RUN_COMPLETED");
    expect(types).toContain("QA_SCHEDULED");
    expect(types).toContain("QA_STARTED");
    expect(types).toContain("QA_PASSED");
    expect(types).toContain("QA_FAILED");
  }, 25_000);

  it("recovers cleanly after SIGKILL of Supervisor: kills orphan workers, marks AgentRun FAILED and QARun INCONCLUSIVE, prevents duplicate daemons", async () => {
    const repo = await makeTempGitRepo();
    await runCliJson(["init", "--cwd", repo, "--json"]);

    const startRes = await runCliJson<DaemonStatusOutput>([
      "daemon",
      "start",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(startRes.body.ok).toBe(true);
    if (!startRes.body.ok) return;
    const originalDaemonPid = startRes.body.data.pid!;
    expect(isProcessAlive(originalDaemonPid)).toBe(true);

    // Attempting to launch a second foreground daemon must fail with ALREADY_EXISTS (exit code 3)
    const dupRes = await runCliJson(
      ["daemon", "run", "--cwd", repo, "--json"],
      { expectFailure: true },
    );
    expect(dupRes.exitCode).toBe(3);
    expect(dupRes.body.ok).toBe(false);
    if (!dupRes.body.ok) {
      expect(dupRes.body.error.code).toBe("ALREADY_EXISTS");
    }

    // Create two tasks: one with a long-running coding worker, one with a long-running QA worker
    const t1Res = await runCliJson<TaskRecord>([
      "task",
      "create",
      "--cwd",
      repo,
      "--title",
      "In-flight coding task",
      "--json",
    ]);
    if (!t1Res.body.ok) throw new Error("Failed to create t1");
    const t1Id = t1Res.body.data.id;

    const t2Res = await runCliJson<TaskRecord>([
      "task",
      "create",
      "--cwd",
      repo,
      "--title",
      "In-flight QA task",
      "--json",
    ]);
    if (!t2Res.body.ok) throw new Error("Failed to create t2");
    const t2Id = t2Res.body.data.id;

    const codingRunRes = await runCliJson<AgentRunRecord>([
      "run",
      "spawn",
      "--cwd",
      repo,
      "--task",
      t1Id,
      "--adapter",
      "shell",
      "--instructions",
      "sleep 30",
      "--json",
    ]);
    if (!codingRunRes.body.ok) throw new Error("Failed to spawn coding run");
    const codingRunId = codingRunRes.body.data.id;
    const codingWorkerPid = codingRunRes.body.data.pid!;
    expect(isProcessAlive(codingWorkerPid)).toBe(true);

    const qaSubmitRes = await runCliJson<QaSubmitOutput>([
      "qa",
      "submit",
      t2Id,
      "--cwd",
      repo,
      "--adapter",
      "shell",
      "--instructions",
      "sleep 30",
      "--json",
    ]);
    if (!qaSubmitRes.body.ok) throw new Error("Failed to submit qa");
    const qaRunId = qaSubmitRes.body.data.qaRun.id;
    const qaAgentRunId = qaSubmitRes.body.data.agentRun.id;
    const qaWorkerPid = qaSubmitRes.body.data.agentRun.pid!;
    expect(isProcessAlive(qaWorkerPid)).toBe(true);

    // Force SIGKILL Supervisor daemon!
    process.kill(originalDaemonPid, "SIGKILL");
    const killDeadline = Date.now() + 2000;
    while (isProcessAlive(originalDaemonPid) && Date.now() < killDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(isProcessAlive(originalDaemonPid)).toBe(false);

    // Restart Supervisor daemon
    const restartRes = await runCliJson<DaemonStatusOutput>([
      "daemon",
      "start",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(restartRes.body.ok).toBe(true);
    if (!restartRes.body.ok) return;
    expect(restartRes.body.data.running).toBe(true);
    expect(restartRes.body.data.pid).not.toBe(originalDaemonPid);

    // Orphan workers should have been terminated during startup recovery
    expect(isProcessAlive(codingWorkerPid)).toBe(false);
    expect(isProcessAlive(qaWorkerPid)).toBe(false);

    // Unfinished AgentRuns should be marked FAILED
    const codingAfter = await runCliJson<AgentRunRecord>([
      "run",
      "status",
      codingRunId,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(codingAfter.body.ok).toBe(true);
    if (codingAfter.body.ok) {
      expect(codingAfter.body.data.status).toBe("FAILED");
      expect(codingAfter.body.data.summary).toContain("supervisor_crash_recovery");
    }

    const qaAgentAfter = await runCliJson<AgentRunRecord>([
      "run",
      "status",
      qaAgentRunId,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(qaAgentAfter.body.ok).toBe(true);
    if (qaAgentAfter.body.ok) {
      expect(qaAgentAfter.body.data.status).toBe("FAILED");
    }

    // Unfinished QARun should be marked INCONCLUSIVE
    const qaAfter = await runCliJson<QARunRecord>([
      "qa",
      "status",
      qaRunId,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(qaAfter.body.ok).toBe(true);
    if (qaAfter.body.ok) {
      expect(qaAfter.body.data.status).toBe("INCONCLUSIVE");
    }

    // Coding task should have been rolled back from EXECUTING to ACTION_READY
    const t1After = await runCliJson<TaskRecord>([
      "task",
      "get",
      t1Id,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(t1After.body.ok).toBe(true);
    if (t1After.body.ok) {
      expect(t1After.body.data.status).toBe("ACTION_READY");
      expect(t1After.body.data.retryCount).toBe(1);
    }
  }, 25_000);

  it("supports Milestone 1 task dep DAG commands, cycle rejection, scheduler status, and issueq status overview", async () => {
    const repo = await makeTempGitRepo();
    await runCliJson(["init", "--cwd", repo, "--json"]);

    for (const id of ["A", "B", "C"]) {
      await runCliJson([
        "task",
        "create",
        "--cwd",
        repo,
        "--id",
        id,
        "--title",
        `Task ${id}`,
        "--json",
      ]);
    }

    // Add A -> B and B -> C
    const dep1 = await runCliJson<TaskDependencyRecord>([
      "task",
      "dep",
      "add",
      "B",
      "--on",
      "A",
      "--stage",
      "action",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(dep1.body.ok).toBe(true);

    const dep2 = await runCliJson<TaskDependencyRecord>([
      "task",
      "dep",
      "add",
      "C",
      "--on",
      "B",
      "--stage",
      "action",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(dep2.body.ok).toBe(true);

    // Reject cycle A -> C (exit code 3, CYCLIC_DEPENDENCY)
    const cycleRes = await runCliJson<unknown>(
      [
        "task",
        "dep",
        "add",
        "A",
        "--on",
        "C",
        "--stage",
        "action",
        "--cwd",
        repo,
        "--json",
      ],
      { expectFailure: true },
    );
    expect(cycleRes.exitCode).toBe(3);
    expect(cycleRes.body.ok).toBe(false);
    if (!cycleRes.body.ok) {
      expect(cycleRes.body.error.code).toBe("CYCLIC_DEPENDENCY");
    }

    // Check dependencies on B (blocked by A)
    const checkB = await runCliJson<TaskDependencyCheckOutput>([
      "task",
      "dep",
      "check",
      "B",
      "--stage",
      "action",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(checkB.body.ok).toBe(true);
    if (checkB.body.ok) {
      expect(checkB.body.data.satisfied).toBe(false);
      expect(checkB.body.data.blockingTaskIds).toEqual(["A"]);
    }

    // Offline `issueq status --json` shows A in Issue Queue with downstreamFanout=2 (B, C)
    const offlineStatus = await runCliJson<WorkflowStatusOutput>([
      "status",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(offlineStatus.body.ok).toBe(true);
    if (offlineStatus.body.ok) {
      expect(offlineStatus.body.data.daemon.running).toBe(false);
      expect(offlineStatus.body.data.queue.map((i) => i.taskId)).toEqual(["A"]);
      expect(offlineStatus.body.data.queue[0]!.downstreamFanout).toBe(2);
      expect(offlineStatus.body.data.completionBuffer).toHaveLength(0);
    }

    // Run A via shell worker -> commits -> enters Completion Buffer -> unlocks B in queue
    const spawnA = await runCliJson<AgentRunRecord>([
      "run",
      "spawn",
      "--cwd",
      repo,
      "--task",
      "A",
      "--role",
      "coding",
      "--adapter",
      "shell",
      "--instructions",
      'echo "a" > a.txt && git add a.txt && git commit -m "feat: A"',
      "--json",
    ]);
    expect(spawnA.body.ok).toBe(true);
    if (!spawnA.body.ok) return;

    await runCliJson([
      "run",
      "wait",
      spawnA.body.data.id,
      "--cwd",
      repo,
      "--timeout",
      "10000",
      "--json",
    ]);

    // Live `issueq status --json` shows Completion Buffer has A and Issue Queue now has B
    const liveStatus = await runCliJson<WorkflowStatusOutput>([
      "status",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(liveStatus.body.ok).toBe(true);
    if (liveStatus.body.ok) {
      expect(liveStatus.body.data.daemon.running).toBe(true);
      expect(liveStatus.body.data.completionBuffer).toHaveLength(1);
      expect(liveStatus.body.data.completionBuffer[0]!.taskId).toBe("A");
      expect(liveStatus.body.data.completionBuffer[0]!.qaStatus).toBe("PENDING");
      expect(liveStatus.body.data.queue.map((i) => i.taskId)).toEqual(["B"]);
    }

    const schedStatus = await runCliJson<SchedulerStateOutput>([
      "scheduler",
      "status",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(schedStatus.body.ok).toBe(true);
  }, 25_000);

  it("supports Milestone 2 snapshot, artifact, task prepare, and task validate CLI commands", async () => {
    const repo = await makeTempGitRepo();
    await runCliJson(["init", "--cwd", repo, "--json"]);

    const snap1Res = await runCliJson<SnapshotRecord>([
      "snapshot",
      "create",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(snap1Res.body.ok).toBe(true);
    if (!snap1Res.body.ok) return;
    const snap1Id = snap1Res.body.data.id;
    expect(snap1Res.body.data.manifest.files["README.md"]).toMatch(/^[0-9a-f]{40}$/);

    const snapGetRes = await runCliJson<SnapshotRecord>([
      "snapshot",
      "get",
      snap1Id,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(snapGetRes.body.ok).toBe(true);

    // Create upstream A and downstream B (B depends on A)
    await runCliJson([
      "task",
      "create",
      "--cwd",
      repo,
      "--id",
      "UP-A",
      "--title",
      "Upstream A",
      "--json",
    ]);
    await runCliJson([
      "task",
      "create",
      "--cwd",
      repo,
      "--id",
      "DOWN-B",
      "--title",
      "Downstream B",
      "--json",
    ]);
    await runCliJson([
      "task",
      "dep",
      "add",
      "DOWN-B",
      "--on",
      "UP-A",
      "--stage",
      "action",
      "--cwd",
      repo,
      "--json",
    ]);

    // Register a manual artifact
    const artRes = await runCliJson<ArtifactRecord>([
      "artifact",
      "register",
      "--cwd",
      repo,
      "--task",
      "DOWN-B",
      "--kind",
      "analysis",
      "--snapshot",
      snap1Id,
      "--path",
      ".issueq/artifacts/notes.md",
      "--json",
    ]);
    expect(artRes.body.ok).toBe(true);

    const artList = await runCliJson<ArtifactRecord[]>([
      "artifact",
      "list",
      "--cwd",
      repo,
      "--task",
      "DOWN-B",
      "--json",
    ]);
    expect(artList.body.ok).toBe(true);
    if (artList.body.ok) {
      expect(artList.body.data).toHaveLength(1);
    }

    // Run task prepare for DOWN-B using shell adapter writing PreparedManifest
    const prepScript = [
      'node -e \'const fs=require("node:fs"); fs.writeFileSync("b-plan.md", "plan"); fs.writeFileSync(process.env.ISSUEQ_PREP_MANIFEST_PATH, JSON.stringify({ snapshotId: process.env.ISSUEQ_BASE_SNAPSHOT_ID, artifacts: [{ kind: "plan", contentPath: "b-plan.md" }], read_set: [{ resourceUri: "README.md", importance: "critical", readPolicy: "eager" }], watched_boundaries: ["README.md"] }));\'',
    ].join(" && ");

    const prepRun = await runCliJson<AgentRunRecord>([
      "task",
      "prepare",
      "DOWN-B",
      "--cwd",
      repo,
      "--adapter",
      "shell",
      "--snapshot",
      snap1Id,
      "--instructions",
      prepScript,
      "--json",
    ]);
    expect(prepRun.body.ok).toBe(true);
    if (!prepRun.body.ok) return;

    await runCliJson([
      "run",
      "wait",
      prepRun.body.data.id,
      "--cwd",
      repo,
      "--timeout",
      "10000",
      "--json",
    ]);

    // DOWN-B should now be WAITING_DEPENDENCY
    const bAfterPrep = await runCliJson<TaskRecord>([
      "task",
      "get",
      "DOWN-B",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(bAfterPrep.body.ok).toBe(true);
    if (bAfterPrep.body.ok) {
      expect(bAfterPrep.body.data.status).toBe("WAITING_DEPENDENCY");
    }

    // Commit a change to README.md and publish snapshot 2 -> task validate should invalidate DOWN-B -> REPREPARING
    fs.writeFileSync(path.join(repo, "README.md"), "# Modified README\n", "utf8");
    await runGit(repo, ["add", "README.md"]);
    await runGit(repo, ["commit", "-m", "docs: modify README"]);

    const snap2Res = await runCliJson<SnapshotRecord>([
      "snapshot",
      "create",
      "--cwd",
      repo,
      "--json",
    ]);
    expect(snap2Res.body.ok).toBe(true);
    if (!snap2Res.body.ok) return;

    const valRes = await runCliJson<TaskValidationOutput>([
      "task",
      "validate",
      "DOWN-B",
      "--snapshot",
      snap2Res.body.data.id,
      "--cwd",
      repo,
      "--json",
    ]);
    expect(valRes.body.ok).toBe(true);
    if (valRes.body.ok) {
      expect(valRes.body.data.valid).toBe(false);
      expect(valRes.body.data.nextStatus).toBe("REPREPARING");
      expect(valRes.body.data.invalidatedReadSets).toContain("README.md");
    }
  }, 25_000);
});
