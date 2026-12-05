import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IssueQService } from "@issueq/core";
import { getHeadCommit, runGit } from "@issueq/git";
import type {
  ArtifactRecord,
  EventReadOutput,
  TaskRecord,
  WorkflowStatusOutput,
} from "@issueq/protocol";
import {
  AdapterRegistry,
  DaemonClient,
  MockAdapter,
  SupervisorDaemon,
} from "@issueq/runtime";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-m2-e2e-"));
  tempDirs.push(dir);
  return dir;
}

async function makeTempGitRepoWithModules(): Promise<string> {
  const dir = makeTempDir();
  await runGit(dir, ["init"]);
  await runGit(dir, ["config", "user.email", "spec@issueq.local"]);
  await runGit(dir, ["config", "user.name", "IssueQ Speculative Test"]);

  fs.mkdirSync(path.join(dir, "src", "moduleA"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "moduleB"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "shared"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "src", "moduleA", "feature.ts"),
    "export const featureA = 1;\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "src", "moduleB", "worker.ts"),
    "export const workerB = 1;\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "src", "moduleB", "types.ts"),
    "export interface ContractB { version: 1 }\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "src", "shared", "config.ts"),
    "export const flag = false;\n",
    "utf8",
  );

  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
    last = await fn();
  }
  return last;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Milestone 2 Two-Phase Preparation / Validation & RCU Snapshot E2E", () => {
  it("Scenario 1 (Clean Reuse): B prepares speculatively while A runs on unrelated files, validates cleanly after A completes, and enters ACTION_READY -> EXECUTING without re-preparing", async () => {
    const repo = await makeTempGitRepoWithModules();
    const baseCommit = await getHeadCommit(repo);
    const { service } = IssueQService.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    const prepCounts: Record<string, number> = {};
    const codingCounts: Record<string, number> = {};
    let bPrepFinishedAt = 0;
    let aCodingFinishedAt = 0;

    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAdapter({
        delayForTask: (req) => {
          if (req.taskId === "A" && req.role === "coding") return 340;
          if (req.taskId === "B" && req.role === "prep") return 60;
          return 50;
        },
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
        onStart: async (req) => {
          if (req.role === "prep") {
            prepCounts[req.taskId] = (prepCounts[req.taskId] ?? 0) + 1;
            bPrepFinishedAt = Date.now();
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
              aCodingFinishedAt = Date.now();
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
      }),
    );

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

      const finalStatus = await waitFor(
        () => client.call<WorkflowStatusOutput>("workflow.status"),
        (s) => s.completionBuffer.length === 2 && s.activeRuns.length === 0,
        15_000,
      );

      expect(finalStatus.completionBuffer.map((c) => c.taskId)).toEqual(["A", "B"]);
      // B finished preparation speculatively BEFORE A finished coding
      expect(bPrepFinishedAt).toBeGreaterThan(0);
      expect(bPrepFinishedAt).toBeLessThan(aCodingFinishedAt);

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
    const { service } = IssueQService.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    const prepCounts: Record<string, number> = {};
    const codingCounts: Record<string, number> = {};

    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAdapter({
        delayForTask: (req) => {
          if (req.taskId === "A" && req.role === "coding") return 340;
          if (req.taskId === "B" && req.role === "prep") return 60;
          return 50;
        },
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
        onStart: async (req) => {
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
      }),
    );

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
    const { service } = IssueQService.initWorkspace(repo, {
      headCommit: baseCommit,
    });
    service.close();

    let activePrep = 0;
    let peakPrep = 0;

    const adapters = new AdapterRegistry();
    adapters.register(
      new MockAdapter({
        delayForTask: (req) => {
          if (req.role === "prep") {
            activePrep += 1;
            if (activePrep > peakPrep) peakPrep = activePrep;
            return 120;
          }
          if (req.taskId === "A") return 420;
          return 40;
        },
        onStart: async (req) => {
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
      }),
    );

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
