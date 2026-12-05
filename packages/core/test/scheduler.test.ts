import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IssueQService,
  IssueQueue,
  PriorityCalculator,
} from "@issueq/core";
import type { TaskRecord } from "@issueq/protocol";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-scheduler-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTask(overrides: Partial<TaskRecord>): TaskRecord {
  const now = new Date("2026-12-05T10:00:00.000Z").toISOString();
  return {
    id: "TASK-1",
    title: "Test task",
    description: "",
    status: "READY",
    priority: 50,
    speculativeAllowed: true,
    acceptanceCriteria: [],
    assignedWorktree: null,
    headCommit: null,
    retryCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@issueq/core PriorityCalculator & IssueQueue", () => {
  it("scores tasks deterministically using role tier, explicit priority, downstream fanout, and wait-time anti-starvation", () => {
    const calc = new PriorityCalculator({
      downstreamWeight: 15,
      waitTimeBoostPerSec: 0.5,
      maxWaitTimeBoost: 40,
    });
    const baseMs = Date.parse("2026-12-05T10:00:00.000Z");

    const coding = calc.scoreTask({
      task: makeTask({ priority: 50 }),
      role: "coding",
      downstreamFanout: 2,
      nowMs: baseMs,
    });
    const repair = calc.scoreTask({
      task: makeTask({ priority: 90 }),
      role: "repair",
      downstreamFanout: 0,
      nowMs: baseMs,
    });
    const prep = calc.scoreTask({
      task: makeTask({ priority: 100 }),
      role: "prep",
      downstreamFanout: 5,
      nowMs: baseMs,
    });

    // Role tier dominates: coding (1000+50+30=1080) > repair (800+90=890) > prep (200+100+75=375)
    expect(coding.score).toBe(1080);
    expect(repair.score).toBe(890);
    expect(prep.score).toBe(375);

    // Waiting time anti-starvation boost accumulates and caps at maxWaitTimeBoost
    const aged = calc.scoreTask({
      task: makeTask({ priority: 50 }),
      role: "coding",
      downstreamFanout: 0,
      nowMs: baseMs + 60_000, // 60s -> +30 boost
    });
    expect(aged.waitBonus).toBe(30);
    expect(aged.score).toBe(1080);

    const capped = calc.scoreTask({
      task: makeTask({ priority: 50 }),
      role: "coding",
      downstreamFanout: 0,
      nowMs: baseMs + 600_000, // 600s -> capped at +40
    });
    expect(capped.waitBonus).toBe(40);
    expect(capped.score).toBe(1090);
  });

  it("builds a prioritized IssueQueue excluding tasks with unmet action dependencies or active runs", () => {
    const dir = makeTempDir();
    const { service } = IssueQService.initWorkspace(dir);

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
