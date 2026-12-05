import { describe, expect, it } from "vitest";
import { parseStructuredCliOutput } from "@issueq/runtime";

describe("structured CLI QA reports", () => {
  it("accepts finite nonnegative token/cost measurements including zero, and ignores invalid usage", () => {
    expect(parseStructuredCliOutput(JSON.stringify({ tokenUsage: { input: 0, output: 3 }, costUsd: 0 }))).toMatchObject({ tokenUsage: { input: 0, output: 3 }, costUsd: 0 });
    expect(parseStructuredCliOutput(JSON.stringify({ tokenUsage: { input: -1, output: 3 }, costUsd: -1 }))?.tokenUsage).toBeUndefined();
    expect(parseStructuredCliOutput(JSON.stringify({ costUsd: -1 }))?.costUsd).toBeUndefined();
  });
  it("preserves defects and details from the final JSON line", () => {
    const report = { verdict: "FAILED", summary: "Auth regression", defects: [{ file: "auth.ts", line: 3, message: "Missing check", suggestion: "Reject anonymous callers" }], details: { command: "pnpm test", failures: 1 } };
    expect(parseStructuredCliOutput(`reviewing...\n${JSON.stringify(report)}\n`)).toMatchObject({ verdict: "FAILED", qaReport: report });
  });

  it("does not salvage a passing verdict from a malformed report", () => {
    expect(parseStructuredCliOutput(JSON.stringify({ verdict: "PASSED", defects: [{ message: "" }] }))?.verdict).toBeUndefined();
  });
});
