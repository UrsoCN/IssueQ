import { describe, expect, it } from "vitest";
import { ResourceScoreboard } from "@issueq/core";

describe("@issueq/core ResourceScoreboard", () => {
  it("does not double-count repeated acquisitions or release another worker's reservation", () => {
    const board = new ResourceScoreboard({ concurrency: { coding: 2 }, maxWorktrees: 2 });
    expect(board.acquire("RUN-1", "coding")).toBe(true);
    expect(board.acquire("RUN-1", "coding")).toBe(true);
    expect(board.acquire("RUN-2", "coding")).toBe(true);
    expect(board.getActiveCountForRole("coding")).toBe(2);
    expect(board.getActiveWorktreeCount()).toBe(2);

    expect(board.release("RUN-1")).toBe(true);
    expect(board.release("RUN-1")).toBe(false);
    expect(board.has("RUN-2")).toBe(true);
    expect(board.availableSlots("coding")).toBe(1);
    expect(board.availableWorktrees()).toBe(1);
  });

  it("releases speculative budget after a reservation is re-keyed to its run", () => {
    const board = new ResourceScoreboard({ concurrency: { prep: 3 }, maxWorktrees: 3, speculativeBudget: 1 });
    expect(board.acquire("TASK-PREP", "prep", true, { speculative: true })).toBe(true);
    expect(board.acquire("OTHER", "prep", true, { speculative: true })).toBe(false);
    board.rekey("TASK-PREP", "RUN-PREP");
    expect(board.getActiveSpeculativeCount()).toBe(1);
    expect(board.release("TASK-PREP")).toBe(false);
    expect(board.release("RUN-PREP")).toBe(true);
    expect(board.getActiveSpeculativeCount()).toBe(0);
    expect(board.acquire("OTHER", "prep", true, { speculative: true })).toBe(true);
  });

  it("tracks per-role concurrency slots and reports backpressure when limits are reached", () => {
    const board = new ResourceScoreboard({
      concurrency: { coding: 2, qa: 1, repair: 1 },
      maxWorktrees: 5,
    });

    expect(board.availableSlots("coding")).toBe(2);
    expect(board.getSnapshot().backpressured).toBe(false);

    expect(board.acquire("RUN-1", "coding", true)).toBe(true);
    expect(board.acquire("RUN-2", "coding", true)).toBe(true);
    // 3rd coding run blocked by role limit
    expect(board.acquire("RUN-3", "coding", true)).toBe(false);
    expect(board.canSchedule("coding", true).allowed).toBe(false);
    expect(board.canSchedule("coding", true).reason).toContain("role_limit_reached:coding");

    // QA still has a slot available
    expect(board.canSchedule("qa", true).allowed).toBe(true);
    expect(board.acquire("RUN-QA-1", "qa", true)).toBe(true);

    const snap = board.getSnapshot();
    expect(snap.totalActiveRuns).toBe(3);
    expect(snap.roles.coding.active).toBe(2);
    expect(snap.roles.coding.available).toBe(0);
    expect(snap.roles.qa.active).toBe(1);
    expect(snap.worktrees.active).toBe(3);
    expect(snap.worktrees.available).toBe(2);
    expect(snap.backpressured).toBe(true);
    expect(snap.backpressureReasons.some((r) => r.includes("coding"))).toBe(true);

    // Releasing restores availability
    expect(board.release("RUN-1")).toBe(true);
    expect(board.availableSlots("coding")).toBe(1);
    expect(board.canSchedule("coding", true).allowed).toBe(true);
  });

  it("enforces global maxWorktrees cap even when role slots remain free", () => {
    const board = new ResourceScoreboard({
      concurrency: { coding: 4, qa: 3, repair: 2 },
      maxWorktrees: 2,
    });

    expect(board.acquire("RUN-1", "coding", true)).toBe(true);
    expect(board.acquire("RUN-2", "qa", true)).toBe(true);

    // Role 'repair' has 2 free slots, but global worktree cap (2) blocks worktree runs
    const checkWithWt = board.canSchedule("repair", true);
    expect(checkWithWt.allowed).toBe(false);
    expect(checkWithWt.reason).toContain("worktree_limit_reached");

    // A non-worktree run is still allowed
    expect(board.canSchedule("repair", false).allowed).toBe(true);

    const snap = board.getSnapshot();
    expect(snap.backpressured).toBe(true);
    expect(snap.backpressureReasons.some((r) => r.includes("worktree_limit_reached"))).toBe(true);
  });
});
