import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const exec = promisify(execFile);
const script = path.resolve(import.meta.dirname, "../../../benchmarks/workflow.mjs");
describe("controlled subprocess workflow comparison", () => {
  it("verifies every mode's actual output and counts recomputation without invented usage", async () => {
    const { stdout } = await exec(process.execPath, [script, "--rounds", "1", "--prep-unit-ms", "1", "--action-ms", "1"], { timeout: 25_000, maxBuffer: 4 * 1024 * 1024 });
    const report = JSON.parse(stdout) as { samples: Array<{ scenario: string; mode: string; correct: boolean; prepUnits: number; metrics: { totals: { inputTokens: number | null; reportedCostUsd: number | null; usageMissingRuns: number; runs: number } }; outputHash: string }>; summaries: unknown[] };
    expect(report.samples).toHaveLength(12); expect(report.summaries).toHaveLength(12);
    for (const scenario of ["chain", "fanout", "mixed"]) {
      const rows = report.samples.filter(row => row.scenario === scenario);
      expect(new Set(rows.map(row => row.outputHash)).size).toBe(1);
      for (const row of rows) {
        expect(row.correct).toBe(true); expect(row.metrics.totals.inputTokens).toBeNull();
        expect(row.metrics.totals.reportedCostUsd).toBeNull(); expect(row.metrics.totals.usageMissingRuns).toBe(row.metrics.totals.runs);
      }
      const units = Object.fromEntries(rows.map(row => [row.mode, row.prepUnits]));
      expect(units.baseline).toBe(9); expect(units.eager).toBe(18);
      expect(units.selective).toBe(scenario === "mixed" ? 15 : 12);
      expect(units.deferred).toBe(scenario === "fanout" ? 9 : 12);
    }
  });
  it("rejects corrupted produced content instead of reporting a successful experiment", async () => {
    await expect(exec(process.execPath, [script, "--rounds", "1", "--scenarios", "mixed", "--modes", "deferred", "--prep-unit-ms", "1", "--action-ms", "1", "--corrupt-output"], { timeout: 10_000 })).rejects.toThrow(/Incorrect produced result D/);
  });
});
