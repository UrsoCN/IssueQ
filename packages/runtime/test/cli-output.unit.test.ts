import { describe, expect, it } from "vitest";
import { parseStructuredCliOutput } from "@issueq/runtime";

describe("structured CLI QA reports", () => {
  it("preserves defects and details from the final JSON line", () => {
    const report = { verdict: "FAILED", summary: "Auth regression", defects: [{ file: "auth.ts", line: 3, message: "Missing check", suggestion: "Reject anonymous callers" }], details: { command: "pnpm test", failures: 1 } };
    expect(parseStructuredCliOutput(`reviewing...\n${JSON.stringify(report)}\n`)).toMatchObject({ verdict: "FAILED", qaReport: report });
  });

  it("does not salvage a passing verdict from a malformed report", () => {
    expect(parseStructuredCliOutput(JSON.stringify({ verdict: "PASSED", defects: [{ message: "" }] }))?.verdict).toBeUndefined();
  });
});
