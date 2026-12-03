import { describe, expect, it } from "vitest";
import {
  ERROR_EXIT_CODE,
  IssueQError,
  TaskCreateInputSchema,
  okEnvelope,
} from "@issueq/protocol";

describe("@issueq/protocol", () => {
  it("applies defaults on TaskCreateInputSchema", () => {
    const parsed = TaskCreateInputSchema.parse({ title: "Implement auth API" });
    expect(parsed.priority).toBe(50);
    expect(parsed.speculativeAllowed).toBe(true);
    expect(parsed.initialStatus).toBe("READY");
    expect(parsed.acceptanceCriteria).toEqual([]);
  });

  it("maps IssueQError to deterministic exit codes", () => {
    const err = new IssueQError("INVALID_STATE_TRANSITION", "bad transition");
    expect(err.exitCode).toBe(ERROR_EXIT_CODE.INVALID_STATE_TRANSITION);
    expect(err.exitCode).toBe(3);
  });

  it("wraps responses in okEnvelope", () => {
    const env = okEnvelope({ taskId: "TASK-1" }, 7);
    expect(env.ok).toBe(true);
    expect(env.data.taskId).toBe("TASK-1");
    expect(env.meta.seq).toBe(7);
  });
});
