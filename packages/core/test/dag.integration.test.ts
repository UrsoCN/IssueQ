import { createTestScope } from "../../../test/helpers.js";
import { describe, expect, it } from "vitest";
import { IssueQError } from "@issueq/protocol";

const scope = createTestScope();

function makeTempDir(): string {
  return scope.tempDir("issueq-dag-test-");
}

describe("@issueq/core Task DAG & DependencyChecker", () => {
  it("persists dependencies, rejects cycles, supports removal, and emits events", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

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
    const { service } = scope.initWorkspace(dir);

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
