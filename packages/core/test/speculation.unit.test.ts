import { describe, expect, it } from "vitest";
import { calculateSpeculativeBudget } from "../src/speculation.js";

describe("bounded measured speculation", () => {
  const policy = { mode: "measured" as const, minSamples: 3, windowSize: 20, wasteBudgetMs: 150 };
  it("falls back with insufficient evidence and respects static zero", () => {
    expect(calculateSpeculativeBudget(4, policy, []).reason).toBe("insufficient_evidence");
    expect(calculateSpeculativeBudget(0, policy, []).effectiveBudget).toBe(0);
    expect(calculateSpeculativeBudget(4, { ...policy, mode: "static" }, []).effectiveBudget).toBe(4);
  });
  it("shrinks expensive invalidation and relaxes only within the configured cap", () => {
    const failed = Array.from({ length: 3 }, () => ({ executionMs: 100, invalidated: true }));
    expect(calculateSpeculativeBudget(4, policy, failed)).toMatchObject({ effectiveBudget: 1, invalidatedSamples: 3, medianPrepMs: 100, riskRate: 1 });
    expect(calculateSpeculativeBudget(4, policy, failed.map(row => ({ ...row, invalidated: false }))).effectiveBudget).toBe(4);
    expect(calculateSpeculativeBudget(4, { ...policy, wasteBudgetMs: 0 }, failed).effectiveBudget).toBe(0);
  });
  it("is deterministic, bounds the window, and ignores invalid costs", () => {
    const rows = [{ executionMs: Number.NaN, invalidated: true }, { executionMs: -1, invalidated: true }, ...Array.from({ length: 4 }, () => ({ executionMs: 100, invalidated: true }))];
    const result = calculateSpeculativeBudget(4, { ...policy, windowSize: 3 }, rows);
    expect(result.samples).toBe(3); expect(result).toEqual(calculateSpeculativeBudget(4, { ...policy, windowSize: 3 }, rows));
  });
});
