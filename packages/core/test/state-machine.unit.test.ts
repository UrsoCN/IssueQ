import { describe, expect, it } from "vitest";
import { IssueQError } from "@issueq/protocol";
import { assertAgentRunTransition, assertQARunTransition, assertTaskTransition, canTransitionAgentRun, canTransitionQARun, canTransitionTask, isTerminalAgentRunStatus, isTerminalQARunStatus, isTerminalTaskStatus } from "@issueq/core";

describe("@issueq/core", () => {
  it("enforces legal and illegal task state transitions", () => {
    expect(canTransitionTask("READY", "ACTION_READY")).toBe(true);
    expect(canTransitionTask("READY", "PREPARING")).toBe(true);
    expect(canTransitionTask("DONE", "EXECUTING")).toBe(false);
    expect(isTerminalTaskStatus("DONE")).toBe(true);
    expect(isTerminalTaskStatus("EXECUTING")).toBe(false);
    expect(() => assertTaskTransition("BACKLOG", "DONE")).toThrow(IssueQError);
  });

  it("enforces legal and illegal AgentRun state transitions", () => {
    expect(canTransitionAgentRun("CREATED", "STARTING")).toBe(true);
    expect(canTransitionAgentRun("STARTING", "RUNNING")).toBe(true);
    expect(canTransitionAgentRun("RUNNING", "COMPLETED")).toBe(true);
    expect(canTransitionAgentRun("RUNNING", "TIMEOUT")).toBe(true);
    expect(canTransitionAgentRun("RUNNING", "CANCELLED")).toBe(true);
    expect(canTransitionAgentRun("COMPLETED", "RUNNING")).toBe(false);
    expect(canTransitionAgentRun("TIMEOUT", "COMPLETED")).toBe(false);

    expect(isTerminalAgentRunStatus("COMPLETED")).toBe(true);
    expect(isTerminalAgentRunStatus("TIMEOUT")).toBe(true);
    expect(isTerminalAgentRunStatus("RUNNING")).toBe(false);

    expect(() => assertAgentRunTransition("FAILED", "RUNNING")).toThrow(
      IssueQError,
    );
    expect(() => assertAgentRunTransition("CREATED", "COMPLETED")).toThrow(
      IssueQError,
    );
  });

  it("enforces legal and illegal QARun state transitions", () => {
    expect(canTransitionQARun("QUEUED", "RUNNING")).toBe(true);
    expect(canTransitionQARun("QUEUED", "INCONCLUSIVE")).toBe(true);
    expect(canTransitionQARun("RUNNING", "PASSED")).toBe(true);
    expect(canTransitionQARun("RUNNING", "FAILED")).toBe(true);
    expect(canTransitionQARun("RUNNING", "INCONCLUSIVE")).toBe(true);
    expect(canTransitionQARun("PASSED", "STALE")).toBe(true);
    expect(canTransitionQARun("FAILED", "STALE")).toBe(true);
    expect(canTransitionQARun("STALE", "RUNNING")).toBe(false);
    expect(canTransitionQARun("PASSED", "FAILED")).toBe(false);

    expect(isTerminalQARunStatus("PASSED")).toBe(true);
    expect(isTerminalQARunStatus("STALE")).toBe(true);
    expect(isTerminalQARunStatus("RUNNING")).toBe(false);

    expect(() => assertQARunTransition("STALE", "PASSED")).toThrow(IssueQError);
    expect(() => assertQARunTransition("QUEUED", "PASSED")).toThrow(IssueQError);
  });
});
