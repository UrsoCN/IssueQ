import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getHeadCommit, runGit } from "@issueq/git";
import type { ArtifactRecord, EventReadOutput, TaskRecord, WorkflowStatusOutput } from "@issueq/protocol";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";

const scope = createTestScope();

async function makeTempGitRepoWithModules(): Promise<string> {
  return createTestGitRepo(scope, "issueq-speculative-test-", {
    "src/moduleA/feature.ts": "export const featureA = 1;\n",
    "src/moduleB/worker.ts": "export const workerB = 1;\n",
    "src/moduleB/types.ts": "export interface ContractB { version: 1 }\n",
    "src/shared/config.ts": "export const flag = false;\n",
  });
}

describe("Milestone 2 Two-Phase Preparation / Validation & RCU Snapshot Integration", () => {
  it("Scenario 1 (Clean Reuse): B prepares speculatively while A runs on unrelated files, validates cleanly after A completes, and enters ACTION_READY -> EXECUTING without re-preparing", async () => {
    const repo = await makeTempGitRepoWithModules();
    const baseCommit = await getHeadCommit(repo);
    const { service } = scope.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    const prepCounts: Record<string, number> = {};
    const codingCounts: Record<string, number> = {};

    const adapters = new AdapterRegistry();
    const controlled = new ControlledAdapter({
      prepManifestForTask: (req) => {
        const planPath = path.join(
          repo,
          ".issueq",
          "artifacts",
          `${req.runId}-plan.md`,
        );
        fs.mkdirSync(path.dirname(planPath), { recursive: true });
        fs.writeFileSync(planPath, `# Plan for ${req.taskId}\n`, "utf8");
        return {
          artifacts: [{ kind: "plan", contentPath: planPath }],
          read_set: [
            {
              resourceUri: "src/moduleB/worker.ts",
              importance: "critical",
              readPolicy: "eager",
            },
            {
              resourceUri: "src/shared/config.ts",
              importance: "low",
              readPolicy: "deferred",
            },
          ],
          watched_boundaries: ["src/moduleB/"],
          deferred_resources: ["src/shared/config.ts"],
          assumptions: ["moduleB remains untouched by Task A"],
        };
      },
      onComplete: async (req) => {
        if (req.role === "prep") {
          prepCounts[req.taskId] = (prepCounts[req.taskId] ?? 0) + 1;
          return;
        }
        if (req.role === "coding") {
          codingCounts[req.taskId] = (codingCounts[req.taskId] ?? 0) + 1;
          if (req.taskId === "A") {
            // Modify unrelated moduleA AND deferred shared/config.ts
            fs.writeFileSync(
              path.join(req.workspace, "src", "moduleA", "feature.ts"),
              "export const featureA = 2;\n",
              "utf8",
            );
            fs.writeFileSync(
              path.join(req.workspace, "src", "shared", "config.ts"),
              "export const flag = true;\n",
              "utf8",
            );
            await runGit(req.workspace, ["add", "."]);
            await runGit(req.workspace, ["commit", "-m", "feat: update moduleA"]);
          } else if (req.taskId === "B") {
            fs.writeFileSync(
              path.join(req.workspace, "src", "moduleB", "worker.ts"),
              "export const workerB = 2;\n",
              "utf8",
            );
            await runGit(req.workspace, ["add", "."]);
            await runGit(req.workspace, ["commit", "-m", "feat: update moduleB"]);
          }
        }
      },
    });
    adapters.register(controlled);

    const supervisor = new SupervisorDaemon({
      repoRoot: repo,
      adapters,
      scheduler: {
        enabled: false,
        tickIntervalMs: 60,
        defaultAdapter: "mock",
        speculativePrepEnabled: true,
        speculativeBudget: 2,
      },
    });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);

      await client.call<TaskRecord>("task.create", {
        id: "A",
        title: "Upstream Task A",
        priority: 80,
      });
      await client.call<TaskRecord>("task.create", {
        id: "B",
        title: "Downstream Task B",
        priority: 70,
        speculativeAllowed: true,
      });
      await client.call("task.dep.add", {
        taskId: "B",
        dependsOnTaskId: "A",
        depStage: "action",
      });

      await client.call("scheduler.start");

      await waitFor(() => controlled.requests, (runs) => runs.length === 2);
      await controlled.complete("B", "prep");
      await waitFor(() => client.call<TaskRecord>("task.get", { taskId: "B" }), (task) => task.status === "WAITING_DEPENDENCY");
      expect((await client.call<TaskRecord>("task.get", { taskId: "A" })).status).toBe("EXECUTING");
      await controlled.complete("A");
      await waitFor(() => controlled.requests, (runs) => runs.some((run) => run.taskId === "B" && run.role === "coding"));
      await controlled.complete("B");

      const finalStatus = await waitFor(
        () => client.call<WorkflowStatusOutput>("workflow.status"),
        (s) => s.completionBuffer.length === 2 && s.activeRuns.length === 0,
        15_000,
      );

      expect(finalStatus.completionBuffer.map((c) => c.taskId)).toEqual(["A", "B"]);
      // B reused its single Preparation result with zero re-preparation
      expect(prepCounts["B"]).toBe(1);
      expect(codingCounts["A"]).toBe(1);
      expect(codingCounts["B"]).toBe(1);

      const events = (
        await client.call<EventReadOutput>("event.read", {
          since: 0,
          limit: 200,
        })
      ).events;

      const bStateChanges = events
        .filter((e) => e.type === "TASK_STATE_CHANGED" && e.entityId === "B")
        .map((e) => `${String(e.payload["from"])}->${String(e.payload["to"])}`);
      expect(bStateChanges).toContain("READY->PREPARING");
      expect(bStateChanges).toContain("PREPARING->PREPARED");
      expect(bStateChanges).toContain("PREPARED->WAITING_DEPENDENCY");
      expect(bStateChanges).toContain("WAITING_DEPENDENCY->VALIDATING");
      expect(bStateChanges).toContain("VALIDATING->ACTION_READY");
      expect(bStateChanges).not.toContain("VALIDATING->REPREPARING");

      expect(
        events.some((e) => e.type === "VALIDATION_PASSED" && e.entityId === "B"),
      ).toBe(true);

      // Artifacts for B should remain VALID
      const arts = await client.call<ArtifactRecord[]>("artifact.list", {
        taskId: "B",
      });
      expect(arts.some((a) => a.status === "VALID")).toBe(true);
    } finally {
      await supervisor.stop();
    }
  });

  it("Scenario 2 (Invalidation & Reprepare): A modifies B's contract boundary, triggering VALIDATING -> REPREPARING -> fresh prep -> ACTION_READY -> EXECUTING", async () => {
    const repo = await makeTempGitRepoWithModules();
    const baseCommit = await getHeadCommit(repo);
    const { service } = scope.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    const prepCounts: Record<string, number> = {};
    const codingCounts: Record<string, number> = {};

    const adapters = new AdapterRegistry();
    const controlled = new ControlledAdapter({
      prepManifestForTask: (req) => {
        const planPath = path.join(
          repo,
          ".issueq",
          "artifacts",
          `${req.runId}-plan.md`,
        );
        fs.mkdirSync(path.dirname(planPath), { recursive: true });
        fs.writeFileSync(
          planPath,
          `# Plan for ${req.taskId} on ${req.snapshotId}\n`,
          "utf8",
        );
        return {
          artifacts: [{ kind: "plan", contentPath: planPath }],
          // Intentionally only declare worker.ts (omitting types.ts) to also prove anti-silent-stale-read!
          read_set: [
            {
              resourceUri: "src/moduleB/worker.ts",
              importance: "critical",
              readPolicy: "eager",
            },
          ],
          watched_boundaries: ["src/moduleB/"],
        };
      },
      onComplete: async (req) => {
        if (req.role === "prep") {
          prepCounts[req.taskId] = (prepCounts[req.taskId] ?? 0) + 1;
          return;
        }
        if (req.role === "coding") {
          codingCounts[req.taskId] = (codingCounts[req.taskId] ?? 0) + 1;
          if (req.taskId === "A") {
            // Task A changes contract file inside moduleB!
            fs.writeFileSync(
              path.join(req.workspace, "src", "moduleB", "types.ts"),
              "export interface ContractB { version: 2; breaking: true }\n",
              "utf8",
            );
            await runGit(req.workspace, ["add", "."]);
            await runGit(req.workspace, ["commit", "-m", "feat: break ContractB"]);
          } else if (req.taskId === "B") {
            fs.writeFileSync(
              path.join(req.workspace, "src", "moduleB", "worker.ts"),
              "export const workerB = 2;\n",
              "utf8",
            );
            await runGit(req.workspace, ["add", "."]);
            await runGit(req.workspace, [
              "commit",
              "-m",
              "feat: adapt moduleB to ContractB v2",
            ]);
          }
        }
      },
    });
    adapters.register(controlled);

    const supervisor = new SupervisorDaemon({
      repoRoot: repo,
      adapters,
      scheduler: {
        enabled: false,
        tickIntervalMs: 60,
        defaultAdapter: "mock",
        speculativePrepEnabled: true,
        speculativeBudget: 2,
      },
    });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);

      await client.call("task.create", {
        id: "A",
        title: "Upstream contract change",
        priority: 80,
      });
      await client.call("task.create", {
        id: "B",
        title: "Downstream consumer B",
        priority: 70,
        speculativeAllowed: true,
      });
      await client.call("task.dep.add", {
        taskId: "B",
        dependsOnTaskId: "A",
        depStage: "action",
      });

      await client.call("scheduler.start");

      await waitFor(() => controlled.requests, (runs) => runs.length === 2);
      await controlled.complete("B", "prep");
      await waitFor(() => client.call<TaskRecord>("task.get", { taskId: "B" }), (task) => task.status === "WAITING_DEPENDENCY");
      await controlled.complete("A");
      await waitFor(() => controlled.requests, (runs) => runs.some((run) => run.taskId === "B" && run.role === "prep"));
      await controlled.complete("B", "prep");
      await waitFor(() => controlled.requests, (runs) => runs.some((run) => run.taskId === "B" && run.role === "coding"));
      await controlled.complete("B");

      const finalStatus = await waitFor(
        () => client.call<WorkflowStatusOutput>("workflow.status"),
        (s) => s.completionBuffer.length === 2 && s.activeRuns.length === 0,
        15_000,
      );

      expect(finalStatus.completionBuffer.map((c) => c.taskId)).toEqual(["A", "B"]);
      // B must have prepared TWICE (initial speculative prep + reprepare after invalidation)
      expect(prepCounts["B"]).toBe(2);
      expect(codingCounts["B"]).toBe(1);

      const events = (
        await client.call<EventReadOutput>("event.read", {
          since: 0,
          limit: 200,
        })
      ).events;

      const bStateChanges = events
        .filter((e) => e.type === "TASK_STATE_CHANGED" && e.entityId === "B")
        .map((e) => `${String(e.payload["from"])}->${String(e.payload["to"])}`);

      expect(bStateChanges).toContain("READY->PREPARING");
      expect(bStateChanges).toContain("PREPARED->WAITING_DEPENDENCY");
      expect(bStateChanges).toContain("WAITING_DEPENDENCY->VALIDATING");
      expect(bStateChanges).toContain("VALIDATING->REPREPARING");
      expect(bStateChanges).toContain("REPREPARING->PREPARED");
      expect(bStateChanges).toContain("VALIDATING->ACTION_READY");

      const failEvent = events.find(
        (e) => e.type === "VALIDATION_FAILED" && e.entityId === "B",
      );
      expect(failEvent).toBeDefined();
      expect(failEvent!.payload["boundaryViolations"]).toContain(
        "src/moduleB/types.ts",
      );
    } finally {
      await supervisor.stop();
    }
  });

  it("enforces speculativeBudget for concurrent speculative prep workers", async () => {
    const repo = await makeTempGitRepoWithModules();
    const baseCommit = await getHeadCommit(repo);
    const { service } = scope.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    let activePrep = 0;
    let peakPrep = 0;

    const adapters = new AdapterRegistry();
    const controlled = new ControlledAdapter({
      onStart: (req) => {
        if (req.role === "prep") {
          activePrep += 1;
          if (activePrep > peakPrep) peakPrep = activePrep;
        }
      },
      onComplete: async (req) => {
        if (req.role === "prep") {
          activePrep -= 1;
          return;
        }
        if (req.role === "coding") {
          const name = `${req.taskId}.txt`;
          fs.writeFileSync(path.join(req.workspace, name), req.taskId, "utf8");
          await runGit(req.workspace, ["add", name]);
          await runGit(req.workspace, ["commit", "-m", `feat: ${req.taskId}`]);
        }
      },
    });
    adapters.register(controlled);

    const supervisor = new SupervisorDaemon({
      repoRoot: repo,
      adapters,
      scheduler: {
        enabled: false,
        tickIntervalMs: 50,
        defaultAdapter: "mock",
        speculativePrepEnabled: true,
        speculativeBudget: 1,
      },
    });
    scope.defer(() => supervisor.stop());
    await supervisor.start();

    try {
      const client = DaemonClient.forRepo(repo);
      await client.call("task.create", { id: "A", title: "Root A", priority: 90 });
      for (const id of ["B1", "B2", "B3"]) {
        await client.call("task.create", {
          id,
          title: `Downstream ${id}`,
          priority: 50,
          speculativeAllowed: true,
        });
        await client.call("task.dep.add", {
          taskId: id,
          dependsOnTaskId: "A",
          depStage: "action",
        });
      }

      await client.call("scheduler.start");

      for (let prepared = 0; prepared < 3; prepared += 1) {
        const pending = await waitFor(
          () => controlled.requests.filter((run) => run.role === "prep"),
          (runs) => runs.length === 1,
        );
        const taskId = pending[0]!.taskId;
        expect((await client.call<TaskRecord>("task.get", { taskId: "A" })).status).toBe("EXECUTING");
        await controlled.complete(taskId, "prep");
        await waitFor(() => client.call<TaskRecord>("task.get", { taskId }), (task) => task.status === "WAITING_DEPENDENCY");
      }
      await controlled.complete("A");
      for (const taskId of ["B1", "B2", "B3"]) {
        await waitFor(() => controlled.requests, (runs) => runs.some((run) => run.taskId === taskId && run.role === "coding"));
        await controlled.complete(taskId);
      }

      const finalStatus = await waitFor(
        () => client.call<WorkflowStatusOutput>("workflow.status"),
        (s) => s.completionBuffer.length === 4 && s.activeRuns.length === 0,
        15_000,
      );

      expect(finalStatus.completionBuffer).toHaveLength(4);
      expect(peakPrep).toBe(1);
    } finally {
      await supervisor.stop();
    }
  });
});
