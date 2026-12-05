import { createTestScope } from "../../../test/helpers.js";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { ResourceScoreboard } from "@issueq/core";

const scope = createTestScope();

function makeTempDir(): string {
  return scope.tempDir("issueq-scoreboard-test-");
}

describe("@issueq/core ResourceScoreboard", () => {
  it("loads custom concurrency, maxWorktrees, and scheduler config from .issueq/config.json", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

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
