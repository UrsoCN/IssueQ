import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getHeadCommit, resolveRef } from "@issueq/git";
import { IssueQError, type AgentRunRecord, type DaemonStatusOutput, type QaSubmitOutput, type QARunRecord, type TaskRecord, type WorkflowStatusOutput } from "@issueq/protocol";
import { AdapterRegistry, CliAgentAdapter, DaemonClient, MockAdapter, ShellAdapter, SupervisorDaemon, isProcessAlive } from "@issueq/runtime";

const scope = createTestScope();

function makeTempDir(): string {
  return scope.tempDir("issueq-runtime-test-");
}

async function makeTempGitRepo(): Promise<string> {
  const dir = await createTestGitRepo(scope, "issueq-runtime-test-");
  return dir;
}

describe("@issueq/runtime", () => {
  it.each([
    { label: "missing", instructions: "true" },
    { label: "malformed", instructions: `node -e 'require("node:fs").writeFileSync(process.env.ISSUEQ_QA_REPORT_PATH, "not-json")'` },
  ])("falls back to exit code for a $label QA report and releases QA capacity", async ({ instructions }) => {
    const repo = await makeTempGitRepo();
    const { service } = scope.initWorkspace(repo);
    const task = service.createTask({ title: "QA report validation" });
    service.transitionTask(task.id, "ACTION_READY");
    service.transitionTask(task.id, "EXECUTING");
    service.transitionTask(task.id, "QA_PENDING", { headCommit: await getHeadCommit(repo) });
    service.close();
    const supervisor = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => supervisor.stop());
    await supervisor.start();
    const client = DaemonClient.forRepo(repo);
    const submitted = await client.call<QaSubmitOutput>("qa.submit", { taskId: task.id, adapter: "shell", instructions });

    const qa = await waitFor(
      () => client.call<QARunRecord>("qa.get", { qaRunId: submitted.qaRun.id }),
      (run) => run.status === "PASSED",
    );
    expect(qa.status).toBe("PASSED");
    expect(qa.reportPath).toBeNull();
    expect((await client.call<TaskRecord>("task.get", { taskId: task.id })).status).toBe("QA_PASSED");
    const state = await waitFor(
      () => client.call<WorkflowStatusOutput>("workflow.status"),
      (status) => status.activeRuns.length === 0 && status.daemon.activeRuns === 0,
    );
    expect(state.scoreboard.roles.qa.active).toBe(0);
  });

  it("spawns async mock worker via Supervisor Unix Socket RPC and persists completion", async () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);
    service.close();

    const supervisor = new SupervisorDaemon({ repoRoot: dir });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = new DaemonClient(supervisor.socketPath);
      const status = await client.call<DaemonStatusOutput>("daemon.status");
      expect(status.running).toBe(true);

      const task = await client.call<TaskRecord>("task.create", {
        title: "Verify async supervisor loop",
      });

      const run = await client.call<AgentRunRecord>("run.spawn", {
        taskId: task.id,
        role: "coding",
        adapter: "mock",
        createWorktree: false,
      });
      expect(run.status).toBe("RUNNING");

      const finished = await waitFor(
        () => client.call<AgentRunRecord>("run.status", { runId: run.id }),
        (r) => r.status !== "RUNNING",
      );
      expect(finished.status).toBe("COMPLETED");
      expect(finished.exitCode).toBe(0);
    } finally {
      await supervisor.stop();
    }
  });

  it("drives coding -> commit capture -> ref anchor -> QA_PENDING -> isolated QA -> QA_PASSED", async () => {
    const repo = await makeTempGitRepo();
    const baseCommit = await getHeadCommit(repo);
    const { service } = scope.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    const supervisor = new SupervisorDaemon({ repoRoot: repo });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);
      const task = await client.call<TaskRecord>("task.create", {
        title: "Implement feature file",
      });
      expect(task.status).toBe("READY");

      const codingRun = await client.call<AgentRunRecord>("run.spawn", {
        taskId: task.id,
        role: "coding",
        adapter: "shell",
        instructions:
          'echo "hello issueq" > feature.txt && git add feature.txt && git commit -m "feat: add feature"',
        createWorktree: true,
      });
      expect(codingRun.status).toBe("RUNNING");

      const completedRun = await waitFor(
        () => client.call<AgentRunRecord>("run.status", { runId: codingRun.id }),
        (r) => r.status === "COMPLETED" || r.status === "FAILED",
      );
      expect(completedRun.status).toBe("COMPLETED");
      expect(completedRun.outputCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(completedRun.outputCommit).not.toBe(baseCommit);

      // Verify Git ref anchoring
      expect(await resolveRef(repo, `refs/issueq/runs/${codingRun.id}`)).toBe(
        completedRun.outputCommit,
      );
      // The durable Run projection is visible before asynchronous Task-ref repair.
      await waitFor(() => resolveRef(repo, `refs/issueq/tasks/${task.id}`),
        (commit) => commit === completedRun.outputCommit);

      // Verify Task transitioned READY -> ACTION_READY -> EXECUTING -> QA_PENDING
      const afterCoding = await client.call<TaskRecord>("task.get", {
        taskId: task.id,
      });
      expect(afterCoding.status).toBe("QA_PENDING");
      expect(afterCoding.headCommit).toBe(completedRun.outputCommit);

      // Main repo working tree should remain untouched
      expect(fs.existsSync(path.join(repo, "feature.txt"))).toBe(false);

      // Submit QA in isolated worktree verifying feature.txt exists in checked out commit
      const qaSubmission = await client.call<QaSubmitOutput>("qa.submit", {
        taskId: task.id,
        adapter: "shell",
        instructions: [
          'test -f feature.txt',
          'node -e \'const fs=require("node:fs"); fs.writeFileSync(process.env.ISSUEQ_QA_REPORT_PATH, JSON.stringify({ verdict: "PASSED", summary: "feature.txt verified in isolated worktree" }));\'',
        ].join(" && "),
      });
      expect(qaSubmission.qaRun.status).toBe("RUNNING");
      expect(qaSubmission.agentRun.worktreePath).not.toBe(repo);

      const finishedQa = await waitFor(
        () =>
          client.call<QARunRecord>("qa.get", {
            qaRunId: qaSubmission.qaRun.id,
          }),
        (q) => q.status !== "RUNNING" && q.status !== "QUEUED",
      );
      expect(finishedQa.status).toBe("PASSED");
      expect(finishedQa.summary).toContain("feature.txt verified");

      const afterQa = await client.call<TaskRecord>("task.get", {
        taskId: task.id,
      });
      expect(afterQa.status).toBe("QA_PASSED");

      // Temporary QA worktree should be cleaned up automatically
      if (qaSubmission.agentRun.worktreePath) {
        await waitFor(
          async () => fs.existsSync(qaSubmission.agentRun.worktreePath!),
          (exists) => !exists,
          2000,
        );
        expect(fs.existsSync(qaSubmission.agentRun.worktreePath)).toBe(false);
      }
    } finally {
      await supervisor.stop();
    }
  });

  it("handles ShellAdapter timeout with SIGTERM -> SIGKILL escalation and marks TIMEOUT / INCONCLUSIVE", async () => {
    const repo = await makeTempGitRepo();
    const { service } = scope.initWorkspace(repo);
    service.close();

    const supervisor = new SupervisorDaemon({
      repoRoot: repo,
      killGraceMs: 150,
    });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);
      const task = await client.call<TaskRecord>("task.create", {
        title: "Timeout handling test",
      });
      // Advance task to QA_PENDING manually to test QA timeout -> INCONCLUSIVE
      await client.call<TaskRecord>("task.update", {
        taskId: task.id,
        status: "ACTION_READY",
      });
      await client.call<TaskRecord>("task.update", {
        taskId: task.id,
        status: "EXECUTING",
      });
      await client.call<TaskRecord>("task.update", {
        taskId: task.id,
        status: "QA_PENDING",
      });

      // Trap SIGTERM so only SIGKILL escalation terminates the worker
      const qa = await client.call<QaSubmitOutput>("qa.submit", {
        taskId: task.id,
        adapter: "shell",
        timeoutMs: 1000,
        instructions: 'trap "" TERM; sleep 30',
      });

      const finishedRun = await waitFor(
        () =>
          client.call<AgentRunRecord>("run.status", {
            runId: qa.agentRun.id,
          }),
        (r) => r.status !== "RUNNING",
        5000,
      );
      expect(finishedRun.status).toBe("TIMEOUT");

      const finishedQa = await waitFor(
        () => client.call<QARunRecord>("qa.get", { qaRunId: qa.qaRun.id }),
        (q) => q.status !== "RUNNING",
      );
      expect(finishedQa.status).toBe("INCONCLUSIVE");

      // Task must remain in QA_PENDING (not falsely marked QA_FAILED)
      const taskAfter = await client.call<TaskRecord>("task.get", {
        taskId: task.id,
      });
      expect(taskAfter.status).toBe("QA_PENDING");
    } finally {
      await supervisor.stop();
    }
  });

  it("retries coding runs without new commit and blocks task once maxRetries is exceeded", async () => {
    const repo = await makeTempGitRepo();
    const { service } = scope.initWorkspace(repo);
    // Set maxRetries = 1 so 1st no-commit -> ACTION_READY (retryCount=1), 2nd -> BLOCKED (retryCount=2)
    fs.writeFileSync(
      service.paths.configPath,
      JSON.stringify({ maxRetries: 1 }, null, 2),
      "utf8",
    );
    service.close();

    const supervisor = new SupervisorDaemon({ repoRoot: repo });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);
      const task = await client.call<TaskRecord>("task.create", {
        title: "No-commit retry test",
      });

      const run1 = await client.call<AgentRunRecord>("run.spawn", {
        taskId: task.id,
        role: "coding",
        adapter: "shell",
        instructions: "echo 'did nothing'",
        createWorktree: true,
      });
      await waitFor(
        () => client.call<AgentRunRecord>("run.status", { runId: run1.id }),
        (r) => r.status !== "RUNNING",
      );

      const after1 = await client.call<TaskRecord>("task.get", {
        taskId: task.id,
      });
      expect(after1.status).toBe("ACTION_READY");
      expect(after1.retryCount).toBe(1);

      const run2 = await client.call<AgentRunRecord>("run.spawn", {
        taskId: task.id,
        role: "coding",
        adapter: "shell",
        instructions: "echo 'still nothing'",
        createWorktree: true,
      });
      await waitFor(
        () => client.call<AgentRunRecord>("run.status", { runId: run2.id }),
        (r) => r.status !== "RUNNING",
      );

      const after2 = await client.call<TaskRecord>("task.get", {
        taskId: task.id,
      });
      expect(after2.status).toBe("BLOCKED");
      expect(after2.retryCount).toBe(2);
    } finally {
      await supervisor.stop();
    }
  });

  it("runs CliAgentAdapter with templates, stdin instructions, and structured JSON output", async () => {
    const repo = await makeTempGitRepo();
    const { service } = scope.initWorkspace(repo);
    const task = service.createTask({ title: "CLI adapter QA test" });
    service.transitionTask(task.id, "ACTION_READY");
    service.transitionTask(task.id, "EXECUTING");
    service.transitionTask(task.id, "QA_PENDING", { headCommit: await getHeadCommit(repo) });
    service.close();

    const registry = new AdapterRegistry();
    registry.register(new MockAdapter());
    registry.register(new ShellAdapter());
    registry.register(
      new CliAgentAdapter({
        name: "node-cli-agent",
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs");
           const input = fs.readFileSync(0, "utf8");
           console.log(JSON.stringify({
             summary: "CLI agent reviewed: " + input.trim(),
             verdict: "FAILED",
             defects: [{ file: "auth.ts", message: "Missing authorization check" }],
             details: { failedTests: 1 },
             tokenUsage: { input: 120, output: 45 }
           }));`,
        ],
        outputFormat: "json",
      }),
    );

    const supervisor = new SupervisorDaemon({
      repoRoot: repo,
      adapters: registry,
    });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);
      const qa = await client.call<QaSubmitOutput>("qa.submit", {
        taskId: task.id,
        adapter: "node-cli-agent",
        instructions: "Check auth invariants",
      });

      const finishedQa = await waitFor(
        () => client.call<QARunRecord>("qa.get", { qaRunId: qa.qaRun.id }),
        (q) => q.status !== "RUNNING",
      );
      expect(finishedQa.status).toBe("FAILED");
      expect(finishedQa.summary).toContain("Check auth invariants");
      expect(finishedQa.report).toMatchObject({ defects: [{ file: "auth.ts", message: "Missing authorization check" }], details: { failedTests: 1 } });

      const taskAfter = await client.call<TaskRecord>("task.get", {
        taskId: task.id,
      });
      expect(taskAfter.status).toBe("QA_FAILED");
    } finally {
      await supervisor.stop();
    }
  });

  it("enforces singleton lock and recovers orphan worker PIDs and active QARuns on startup", async () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    const task = service.createTask({
      title: "Orphan recovery task",
      description: "",
      priority: 50,
      speculativeAllowed: true,
      acceptanceCriteria: [],
      initialStatus: "READY",
    });
    service.transitionTask(task.id, "ACTION_READY");
    service.transitionTask(task.id, "EXECUTING");

    const orphanRun = service.createRunRecord({
      taskId: task.id,
      role: "coding",
      adapter: "shell",
      worktreePath: dir,
    });
    service.transitionRun(orphanRun.id, "STARTING", { worktreePath: dir });

    // Spawn an independent detached orphan sleep process carrying ISSUEQ_RUN_ID
    const orphanChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      cwd: dir,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ISSUEQ_RUN_ID: orphanRun.id },
    });
    orphanChild.unref();
    const orphanPid = orphanChild.pid!;
    scope.defer(async () => {
      if (isProcessAlive(orphanPid)) {
        orphanChild.kill("SIGKILL");
        await waitFor(() => isProcessAlive(orphanPid), (alive) => !alive, 2_000, "owned orphan worker to exit");
      }
    });
    expect(isProcessAlive(orphanPid)).toBe(true);

    service.transitionRun(orphanRun.id, "RUNNING", { pid: orphanPid });

    const orphanQa = service.createQARun({
      taskId: task.id,
      targetCommit: "c".repeat(40),
    });
    service.transitionQARun(orphanQa.id, "RUNNING");
    service.close();

    // Starting Supervisor should kill the orphan worker, mark AgentRun FAILED, QARun INCONCLUSIVE, and roll Task back
    const supervisor1 = new SupervisorDaemon({
      repoRoot: dir,
      killGraceMs: 200,
    });
    scope.defer(() => supervisor1.stop());
    await supervisor1.start();

    try {
      // Starting a second Supervisor on the same workspace must fail with ALREADY_EXISTS
      const supervisor2 = new SupervisorDaemon({ repoRoot: dir });
      await expect(supervisor2.start()).rejects.toThrow(IssueQError);
      await supervisor2.stop().catch(() => {});

      expect(isProcessAlive(orphanPid)).toBe(false);

      const client = DaemonClient.forRepo(dir);
      const recoveredRun = await client.call<AgentRunRecord>("run.status", {
        runId: orphanRun.id,
      });
      expect(recoveredRun.status).toBe("FAILED");
      expect(recoveredRun.summary).toContain("supervisor_crash_recovery");

      const recoveredQa = await client.call<QARunRecord>("qa.get", {
        qaRunId: orphanQa.id,
      });
      expect(recoveredQa.status).toBe("INCONCLUSIVE");

      const recoveredTask = await client.call<TaskRecord>("task.get", {
        taskId: task.id,
      });
      expect(recoveredTask.status).toBe("ACTION_READY");
      expect(recoveredTask.retryCount).toBe(1);
    } finally {
      await supervisor1.stop();
    }
  });
});
