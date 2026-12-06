import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getHeadCommit, resolveRef, runGit } from "@issueq/git";
import type { CompletionBufferEntry, QaSubmitOutput, QARunRecord, TaskRecord, WorkflowStatusOutput } from "@issueq/protocol";
import { AdapterRegistry, DaemonClient, MockAdapter, ShellAdapter, SupervisorDaemon } from "@issueq/runtime";

const scope = createTestScope();

async function makeTempGitRepo(): Promise<string> {
  const dir = await createTestGitRepo(scope, "issueq-scheduler-test-");
  return dir;
}

describe("Milestone 1 Out-of-Order Scheduler Integration", () => {
  it("dispatches A/B/D concurrently, completes B/D out-of-order before A, auto-triggers C after A, and E after B+C", async () => {
    const repo = await makeTempGitRepo();
    const baseCommit = await getHeadCommit(repo);
    const { service } = scope.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    const timeline: string[] = [];
    const startOrder: string[] = [];
    const completionOrder: string[] = [];
    let currentConcurrent = 0;
    let maxConcurrent = 0;

    const adapters = new AdapterRegistry();
    const controlled = new ControlledAdapter({
      onStart: (req) => {
        timeline.push(`start:${req.taskId}`);
        startOrder.push(req.taskId);
        currentConcurrent += 1;
        if (currentConcurrent > maxConcurrent) {
          maxConcurrent = currentConcurrent;
        }
      },
      onComplete: async (req) => {
        if (req.role === "coding") {
          const filename = `${req.taskId}.txt`;
          fs.writeFileSync(
            path.join(req.workspace, filename),
            `output from ${req.taskId}\n`,
            "utf8",
          );
          await runGit(req.workspace, ["add", filename]);
          await runGit(req.workspace, [
            "commit",
            "-m",
            `feat: complete ${req.taskId}`,
          ]);
        }
        timeline.push(`complete:${req.taskId}`);
        completionOrder.push(req.taskId);
        currentConcurrent -= 1;
      },
    });
    adapters.register(controlled);

    const supervisor = new SupervisorDaemon({
      repoRoot: repo,
      adapters,
      scheduler: {
        enabled: false, // build DAG first, then start scheduler cleanly
        tickIntervalMs: 100,
        defaultAdapter: "mock",
      },
    });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);

      // Build 5-task DAG: A -> C, B -> E, C -> E, D
      for (const id of ["A", "B", "C", "D", "E"]) {
        await client.call<TaskRecord>("task.create", {
          id,
          title: `Task ${id}`,
          priority: 50,
        });
      }
      await client.call("task.dep.add", {
        taskId: "C",
        dependsOnTaskId: "A",
        depStage: "action",
      });
      await client.call("task.dep.add", {
        taskId: "E",
        dependsOnTaskId: "B",
        depStage: "action",
      });
      await client.call("task.dep.add", {
        taskId: "E",
        dependsOnTaskId: "C",
        depStage: "action",
      });

      // Start SchedulerLoop
      await client.call("scheduler.start");

      await waitFor(() => controlled.requests, (runs) => runs.length === 3, 5_000, "A/B/D to start");
      expect(new Set(controlled.requests.map((run) => run.taskId))).toEqual(new Set(["A", "B", "D"]));
      await Promise.all([controlled.complete("B"), controlled.complete("D")]);
      const beforeA = await waitFor(
        () => client.call<WorkflowStatusOutput>("workflow.status"),
        (state) => state.completionBuffer.length === 2,
      );
      expect(beforeA.activeRuns.map((run) => run.taskId)).toEqual(["A"]);
      expect(startOrder).not.toContain("C");
      expect(startOrder).not.toContain("E");

      await controlled.complete("A");
      await waitFor(() => controlled.requests, (runs) => runs.some((run) => run.taskId === "C"));
      expect(startOrder).not.toContain("E");
      await controlled.complete("C");
      await waitFor(() => controlled.requests, (runs) => runs.some((run) => run.taskId === "E"));
      await controlled.complete("E");

      // Wait until all 5 tasks complete coding and enter Completion Buffer
      const finalStatus = await waitFor(
        () => client.call<WorkflowStatusOutput>("workflow.status"),
        (s) => s.completionBuffer.length === 5 && s.activeRuns.length === 0,
        15_000,
      );

      expect(finalStatus.completionBuffer).toHaveLength(5);
      expect(finalStatus.scheduler.dispatchedCount).toBe(5);
      expect(finalStatus.queue).toHaveLength(0);

      // 1. A, B, D must be the first 3 dispatched tasks and run concurrently
      expect(new Set(startOrder.slice(0, 3))).toEqual(new Set(["A", "B", "D"]));
      expect(maxConcurrent).toBeGreaterThanOrEqual(3);

      // 2. B and D complete out-of-order before A finishes
      const doneA = timeline.indexOf("complete:A");
      const doneB = timeline.indexOf("complete:B");
      const doneC = timeline.indexOf("complete:C");
      const doneD = timeline.indexOf("complete:D");
      expect(doneB).toBeLessThan(doneA);
      expect(doneD).toBeLessThan(doneA);

      // 3. C is triggered only after A completes
      expect(timeline.indexOf("start:C")).toBeGreaterThan(doneA);

      // 4. E is triggered only after BOTH B and C complete
      expect(timeline.indexOf("start:E")).toBeGreaterThan(Math.max(doneB, doneC));

      // 5. Completion Buffer reflects out-of-order completion sequence (B/D before A, A before C, C before E)
      const bufferIds = finalStatus.completionBuffer.map((c) => c.taskId);
      expect(bufferIds.indexOf("B")).toBeLessThan(bufferIds.indexOf("A"));
      expect(bufferIds.indexOf("D")).toBeLessThan(bufferIds.indexOf("A"));
      expect(bufferIds.indexOf("A")).toBeLessThan(bufferIds.indexOf("C"));
      expect(bufferIds.indexOf("C")).toBeLessThan(bufferIds.indexOf("E"));

      for (const entry of finalStatus.completionBuffer) {
        const dependencies = entry.taskId === "C" ? ["A"] : entry.taskId === "E" ? ["A", "B", "C"] : [];
        if (dependencies.length === 0) expect(entry.baseCommit).toBe(baseCommit);
        for (const dependency of dependencies) {
          expect((await runGit(repo, ["show", `${entry.baseCommit}:${dependency}.txt`])).stdout).toBe(`output from ${dependency}`);
        }
        if (entry.taskId === "E") await expect(runGit(repo, ["show", `${entry.baseCommit}:D.txt`])).rejects.toMatchObject({ code: "GIT_ERROR" });
        expect(entry.outputCommit).toMatch(/^[0-9a-f]{40}$/);
        expect(entry.outputCommit).not.toBe(baseCommit);
        expect(entry.qaStatus).toBe("PENDING");
        expect(await resolveRef(repo, `refs/issueq/tasks/${entry.taskId}`)).toBe(
          entry.outputCommit,
        );
      }

      expect(completionOrder).toHaveLength(5);
    } finally {
      await supervisor.stop();
    }
  });

  it("enforces coding concurrency limits with backpressure and prioritizes higher-fanout / higher-priority tasks first", async () => {
    const repo = await makeTempGitRepo();
    const baseCommit = await getHeadCommit(repo);
    const { service } = scope.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    const cfg = service.loadConfig();
    fs.writeFileSync(
      service.paths.configPath,
      JSON.stringify(
        {
          ...cfg,
          concurrency: { ...cfg.concurrency, coding: 2 },
          maxWorktrees: 8, // Includes retained results; this case isolates the coding slot limit.
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    service.close();

    let currentActive = 0;
    let peakActive = 0;
    const startOrder: string[] = [];
    let observedBackpressure = false;

    const adapters = new AdapterRegistry();
    const controlled = new ControlledAdapter({
      onStart: (req) => {
        startOrder.push(req.taskId);
        currentActive += 1;
        if (currentActive > peakActive) peakActive = currentActive;
      },
      onComplete: async (req) => {
        const filename = `${req.taskId}.txt`;
        fs.writeFileSync(path.join(req.workspace, filename), req.taskId, "utf8");
        await runGit(req.workspace, ["add", filename]);
        await runGit(req.workspace, ["commit", "-m", `feat: ${req.taskId}`]);
        currentActive -= 1;
      },
    });
    adapters.register(controlled);

    const supervisor = new SupervisorDaemon({
      repoRoot: repo,
      adapters,
      scheduler: {
        enabled: false,
        tickIntervalMs: 80,
        defaultAdapter: "mock",
      },
    });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);

      await client.call("task.create", { id: "LOW", title: "Low", priority: 10 });
      await client.call("task.create", { id: "MID", title: "Mid", priority: 50 });
      await client.call("task.create", { id: "HIGH", title: "High", priority: 90 });
      await client.call("task.create", { id: "FAN", title: "Fanout root", priority: 60 });
      await client.call("task.create", { id: "LEAF1", title: "Leaf 1", priority: 10 });
      await client.call("task.create", { id: "LEAF2", title: "Leaf 2", priority: 10 });
      await client.call("task.create", { id: "LEAF3", title: "Leaf 3", priority: 10 });
      // FAN has 3 downstream leaves => +45 fanout bonus (60+45=105 > HIGH=90)
      await client.call("task.dep.add", { taskId: "LEAF1", dependsOnTaskId: "FAN" });
      await client.call("task.dep.add", { taskId: "LEAF2", dependsOnTaskId: "FAN" });
      await client.call("task.dep.add", { taskId: "LEAF3", dependsOnTaskId: "FAN" });

      await client.call("scheduler.start");

      // Observe backpressure while coding slots (2/2) are saturated
      const midStatus = await waitFor(
        () => client.call<WorkflowStatusOutput>("workflow.status"),
        (s) => s.scoreboard.backpressured && s.scoreboard.roles.coding.active === 2,
        5_000,
      );
      if (midStatus.scoreboard.backpressured) {
        observedBackpressure = true;
      }

      let completed = 0;
      while (completed < 7) {
        const pending = await waitFor(() => controlled.requests, (runs) => runs.length > 0);
        await Promise.all(pending.map((run) => controlled.complete(run.taskId, run.role)));
        completed += pending.length;
      }

      const finalStatus = await waitFor(
        () => client.call<WorkflowStatusOutput>("workflow.status"),
        // Durable completion precedes asynchronous finalizer / resource release.
        (s) => s.completionBuffer.length === 7 && s.activeRuns.length === 0 && s.scoreboard.totalActiveRuns === 0,
        15_000,
      );

      expect(observedBackpressure).toBe(true);
      expect(peakActive).toBeLessThanOrEqual(2);
      // FAN (fanout=3 -> 105) and HIGH (prio=90) must be the first two dispatched
      expect(startOrder.slice(0, 2)).toEqual(["FAN", "HIGH"]);
      expect(finalStatus.scoreboard.backpressured).toBe(false);
    } finally {
      await supervisor.stop();
    }
  });

  it("synchronizes Completion Buffer qaStatus when QA runs pass", async () => {
    const repo = await makeTempGitRepo();
    const baseCommit = await getHeadCommit(repo);
    const { service } = scope.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAdapter({
        delayMs: 40,
        qaVerdict: "PASSED",
        onStart: async (req) => {
          if (req.role === "coding") {
            fs.writeFileSync(path.join(req.workspace, "done.txt"), "ok\n", "utf8");
            await runGit(req.workspace, ["add", "done.txt"]);
            await runGit(req.workspace, ["commit", "-m", "feat: done"]);
          }
        },
      }),
    );
    adapters.register(new ShellAdapter());

    const supervisor = new SupervisorDaemon({
      repoRoot: repo,
      adapters,
      scheduler: {
        enabled: true,
        tickIntervalMs: 80,
        defaultAdapter: "mock",
      },
    });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);
      const task = await client.call<TaskRecord>("task.create", {
        id: "QA-BUF",
        title: "Verify QA status in completion buffer",
      });

      const afterCoding = await waitFor(
        () => client.call<CompletionBufferEntry[]>("completion.list", { taskId: task.id }),
        (list) => list.length === 1,
        5_000,
      );
      expect(afterCoding[0]!.qaStatus).toBe("PENDING");

      const qa = await client.call<QaSubmitOutput>("qa.submit", {
        taskId: task.id,
        adapter: "mock",
      });
      await waitFor(
        () => client.call<QARunRecord>("qa.get", { qaRunId: qa.qaRun.id }),
        (q) => q.status === "PASSED",
        5_000,
      );

      const afterQa = await client.call<CompletionBufferEntry[]>("completion.list", {
        taskId: task.id,
      });
      expect(afterQa[0]!.qaStatus).toBe("PASSED");
    } finally {
      await supervisor.stop();
    }
  });
});
