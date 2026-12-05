import { createTestScope } from "../../../test/helpers.js";
import { describe, expect, it } from "vitest";
import { IssueQueue, PriorityCalculator } from "@issueq/core";

const scope = createTestScope();

function makeTempDir(): string {
  return scope.tempDir("issueq-scheduler-test-");
}

describe("@issueq/core PriorityCalculator & IssueQueue", () => {
  it("schedules beyond 500 blocked candidates and invalidates cached dependency state", () => {
    const { service } = scope.initWorkspace(makeTempDir());
    service.createTask({ id: "upstream", title: "upstream", initialStatus: "BACKLOG" });
    service.db.transaction(() => {
      for (let i = 0; i < 510; i++) {
        const id = `blocked-${i}`;
        service.createTask({ id, title: id, priority: 100 });
        service.addTaskDependency({ taskId: id, dependsOnTaskId: "upstream" });
      }
    })();
    service.createTask({ id: "runnable", title: "runnable", priority: 1 });
    expect(IssueQueue.build(service).map((item) => item.taskId)).toEqual(["runnable"]);
    service.addTaskDependency({ taskId: "runnable", dependsOnTaskId: "upstream" });
    expect(IssueQueue.build(service)).toHaveLength(0);
    service.removeTaskDependency({ taskId: "runnable", dependsOnTaskId: "upstream" });
    expect(IssueQueue.build(service).map((item) => item.taskId)).toEqual(["runnable"]);
  });
  it("builds a prioritized IssueQueue excluding tasks with unmet action dependencies or active runs", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    try {
      // Graph: A -> C, B -> E, C -> E, D (independent)
      service.createTask({ id: "A", title: "Task A", priority: 50 });
      service.createTask({ id: "B", title: "Task B", priority: 50 });
      service.createTask({ id: "C", title: "Task C", priority: 60 });
      service.createTask({ id: "D", title: "Task D", priority: 50 });
      service.createTask({ id: "E", title: "Task E", priority: 70 });

      service.addTaskDependency({ taskId: "C", dependsOnTaskId: "A", depStage: "action" });
      service.addTaskDependency({ taskId: "E", dependsOnTaskId: "B", depStage: "action" });
      service.addTaskDependency({ taskId: "E", dependsOnTaskId: "C", depStage: "action" });

      // Initially only A, B, D are eligible (C blocked by A, E blocked by B & C)
      // Downstream fanout: A unlocks {C, E} = 2; B unlocks {E} = 1; D unlocks {} = 0
      const q1 = IssueQueue.build(service, { nowMs: Date.now() });
      expect(q1.map((i) => i.taskId)).toEqual(["A", "B", "D"]);
      expect(q1[0]!.downstreamFanout).toBe(2);
      expect(q1[1]!.downstreamFanout).toBe(1);
      expect(q1[2]!.downstreamFanout).toBe(0);

      // Once A reaches QA_PENDING, C becomes eligible while E is still blocked by B & C
      service.transitionTask("A", "ACTION_READY");
      service.transitionTask("A", "EXECUTING");
      service.transitionTask("A", "QA_PENDING");

      const q2 = IssueQueue.build(service, { nowMs: Date.now() });
      expect(q2.map((i) => i.taskId)).toEqual(["C", "B", "D"]);

      // Exclude task with an active run
      service.createRunRecord({ taskId: "C", role: "coding", adapter: "mock" });
      const q3 = IssueQueue.build(service, { nowMs: Date.now() });
      expect(q3.map((i) => i.taskId)).toEqual(["B", "D"]);
    } finally {
      service.close();
    }
  });
});
