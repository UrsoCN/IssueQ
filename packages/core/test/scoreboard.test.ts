import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IssueQService, ResourceScoreboard } from "@issueq/core";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-scoreboard-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@issueq/core ResourceScoreboard", () => {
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

  it("loads custom concurrency, maxWorktrees, and scheduler config from .issueq/config.json", () => {
    const dir = makeTempDir();
    const { service } = IssueQService.initWorkspace(dir);

    try {
      const customConfig = {
        ...service.loadConfig(),
        concurrency: { coding: 2, qa: 2, repair: 1, prep: 1 },
        maxWorktrees: 4,
        scheduler: {
          enabled: true,
          tickIntervalMs: 250,
          requireQaForDependencies: true,
          downstreamWeight: 20,
          waitTimeBoostPerSec: 1.0,
          maxWaitTimeBoost: 50,
        },
      };
      fs.writeFileSync(
        service.paths.configPath,
        JSON.stringify(customConfig, null, 2) + "\n",
        "utf8",
      );

      const loaded = service.loadConfig();
      expect(loaded.concurrency.coding).toBe(2);
      expect(loaded.concurrency.qa).toBe(2);
      expect(loaded.concurrency.repair).toBe(1);
      expect(loaded.concurrency.planner).toBe(2); // merged default
      expect(loaded.maxWorktrees).toBe(4);
      expect(loaded.scheduler.enabled).toBe(true);
      expect(loaded.scheduler.tickIntervalMs).toBe(250);
      expect(loaded.scheduler.requireQaForDependencies).toBe(true);
      expect(loaded.scheduler.downstreamWeight).toBe(20);
    } finally {
      service.close();
    }
  });
});
