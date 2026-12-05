import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IssueQService,
  computeDownstreamFanout,
  wouldCreateCycle,
} from "@issueq/core";
import { IssueQError } from "@issueq/protocol";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-dag-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@issueq/core Task DAG & DependencyChecker", () => {
  it("detects direct, self, and multi-hop cycles while allowing diamond DAGs", () => {
    const edges = [
      { taskId: "C", dependsOnTaskId: "A", depStage: "action" as const },
      { taskId: "E", dependsOnTaskId: "B", depStage: "action" as const },
      { taskId: "E", dependsOnTaskId: "C", depStage: "action" as const },
    ];

    // Self-loop
    expect(wouldCreateCycle(edges, "A", "A")).toBe(true);
    // Direct cycle (A depends on C while C depends on A)
    expect(wouldCreateCycle(edges, "A", "C")).toBe(true);
    // Multi-hop cycle (A -> E -> C -> A)
    expect(wouldCreateCycle(edges, "A", "E")).toBe(true);
    // Valid additional edge in diamond (B -> A creates A <- B, A <- C, B <- E, C <- E)
    expect(wouldCreateCycle(edges, "B", "A")).toBe(false);

    // Transitive downstream fanout counts
    const fanout = computeDownstreamFanout([
      ...edges,
      { taskId: "B", dependsOnTaskId: "A", depStage: "action" as const },
    ]);
    expect(fanout.get("A")).toBe(3); // B, C, E
    expect(fanout.get("B")).toBe(1); // E
    expect(fanout.get("C")).toBe(1); // E
    expect(fanout.get("E")).toBe(0);
  });

  it("persists dependencies, rejects cycles, supports removal, and emits events", () => {
    const dir = makeTempDir();
    const { service } = IssueQService.initWorkspace(dir);

    try {
      service.createTask({ id: "A", title: "Task A" });
      service.createTask({ id: "B", title: "Task B" });
      service.createTask({ id: "C", title: "Task C" });

      const dep1 = service.addTaskDependency({
        taskId: "B",
        dependsOnTaskId: "A",
        depStage: "action",
      });
      expect(dep1.taskId).toBe("B");
      expect(dep1.dependsOnTaskId).toBe("A");
      expect(dep1.depStage).toBe("action");

      service.addTaskDependency({
        taskId: "C",
        dependsOnTaskId: "B",
        depStage: "action",
      });

      // Duplicate edge rejected
      expect(() =>
        service.addTaskDependency({
          taskId: "B",
          dependsOnTaskId: "A",
          depStage: "action",
        }),
      ).toThrowError(IssueQError);

      // Self-loop rejected with CYCLIC_DEPENDENCY
      try {
        service.addTaskDependency({ taskId: "A", dependsOnTaskId: "A" });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(IssueQError);
        expect((err as IssueQError).code).toBe("CYCLIC_DEPENDENCY");
      }

      // 3-hop cycle A -> C -> B -> A rejected
      try {
        service.addTaskDependency({ taskId: "A", dependsOnTaskId: "C" });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(IssueQError);
        expect((err as IssueQError).code).toBe("CYCLIC_DEPENDENCY");
      }

      // Removing C -> B breaks the path so A -> C becomes legal
      const removed = service.removeTaskDependency({
        taskId: "C",
        dependsOnTaskId: "B",
        depStage: "action",
      });
      expect(removed.removed).toBe(1);

      const reversed = service.addTaskDependency({
        taskId: "A",
        dependsOnTaskId: "C",
        depStage: "action",
      });
      expect(reversed.taskId).toBe("A");

      const events = service.readEvents({ since: 0, limit: 50 }).events;
      expect(events.some((e) => e.type === "TASK_DEPENDENCY_ADDED")).toBe(true);
      expect(events.some((e) => e.type === "TASK_DEPENDENCY_REMOVED")).toBe(true);
    } finally {
      service.close();
    }
  });

  it("evaluates action dependency satisfaction in default and strict-QA modes", () => {
    const dir = makeTempDir();
    const { service } = IssueQService.initWorkspace(dir);

    try {
      service.createTask({ id: "A", title: "Task A" });
      service.createTask({ id: "B", title: "Task B" });
      service.createTask({ id: "C", title: "Task C" });

      service.addTaskDependency({ taskId: "C", dependsOnTaskId: "A", depStage: "action" });
      service.addTaskDependency({ taskId: "C", dependsOnTaskId: "B", depStage: "action" });

      // Initially blocked by both A and B
      const initial = service.checkTaskDependencies("C", "action");
      expect(initial.satisfied).toBe(false);
      expect(initial.blockingTaskIds).toEqual(["A", "B"]);

      // Move A to QA_PENDING (coding finished)
      service.transitionTask("A", "ACTION_READY");
      service.transitionTask("A", "EXECUTING");
      service.transitionTask("A", "QA_PENDING");

      const partial = service.checkTaskDependencies("C", "action");
      expect(partial.satisfied).toBe(false);
      expect(partial.blockingTaskIds).toEqual(["B"]);

      // Move B to QA_PENDING
      service.transitionTask("B", "ACTION_READY");
      service.transitionTask("B", "EXECUTING");
      service.transitionTask("B", "QA_PENDING");

      // Default Phase 1 mode: QA_PENDING satisfies action dep
      expect(service.checkTaskDependencies("C", "action").satisfied).toBe(true);

      // Strict QA mode: QA_PENDING is not enough until QA_PASSED
      const strict = service.checkTaskDependencies("C", "action", {
        requireQaForDependencies: true,
      });
      expect(strict.satisfied).toBe(false);
      expect(strict.blockingTaskIds).toEqual(["A", "B"]);

      service.transitionTask("A", "QA_PASSED");
      service.transitionTask("B", "QA_PASSED");
      expect(
        service.checkTaskDependencies("C", "action", {
          requireQaForDependencies: true,
        }).satisfied,
      ).toBe(true);
    } finally {
      service.close();
    }
  });
});
