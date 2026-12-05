import { describe, expect, it } from "vitest";
import { PriorityCalculator } from "@issueq/core";
import type { TaskRecord } from "@issueq/protocol";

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
});
