import { describe, expect, it } from "vitest";
import { CliAdapterTemplateSchema, ERROR_EXIT_CODE, EventTypeSchema, IssueQError, QAReportSchema, QaSubmitInputSchema, RunWaitInputSchema, TaskCreateInputSchema, type TaskCreateInput, okEnvelope, IntegrationConfigSchema, IntegrationRequestInputSchema, IntegrationApproveInputSchema } from "@issueq/protocol";
import { ReadSetEntryInputSchema } from "@issueq/protocol";

describe("@issueq/protocol", () => {
  it("allows root-directory inputs but rejects root files and unsupported non-file deferred reads", () => {
    expect(ReadSetEntryInputSchema.parse({ resourceUri: "./", resourceKind: "directory" }).resourceUri).toBe(".");
    expect(ReadSetEntryInputSchema.safeParse({ resourceUri: "." }).success).toBe(false);
    for (const resourceKind of ["directory", "contract"]) expect(ReadSetEntryInputSchema.safeParse({ resourceUri: "src", resourceKind, readPolicy: "deferred" }).success).toBe(false);
  });
  it("validates integration refs, exact approval identifiers and bounded literal CI configuration", () => {
    expect(IntegrationConfigSchema.parse({})).toEqual({ targetRef: "refs/heads/issueq/integration", timeoutMs: 600000 });
    for (const targetRef of ["HEAD", "refs/remotes/origin/main", "refs/heads/../main", "refs/heads/.hidden", "refs/heads/main.lock", "refs/heads/main@{1}", "refs/heads/main\n"]) {
      expect(IntegrationRequestInputSchema.safeParse({ taskId: "A", targetRef }).success).toBe(false);
    }
    for (const ciCommand of [[], [""], ["   "], ["node", "\0"]]) expect(IntegrationRequestInputSchema.safeParse({ taskId: "A", ciCommand }).success).toBe(false);
    expect(IntegrationConfigSchema.safeParse({ timeoutMs: 2 ** 31 }).success).toBe(false);
    expect(IntegrationApproveInputSchema.safeParse({ integrationId: "I", candidateCommit: "c", validationId: "v", approver: " " }).success).toBe(false);
    expect(IntegrationRequestInputSchema.parse({ taskId: "A", ciCommand: ["node", "{{workspace}};$(echo literal)"] }).ciCommand![1]).toBe("{{workspace}};$(echo literal)");
  });
  it("applies defaults on TaskCreateInputSchema", () => {
    const input: TaskCreateInput = { title: "Implement auth API" };
    const parsed = TaskCreateInputSchema.parse(input);
    expect(parsed.priority).toBe(50);
    expect(parsed.speculativeAllowed).toBe(true);
    expect(parsed.initialStatus).toBe("READY");
    expect(parsed.acceptanceCriteria).toEqual([]);
  });

  it("maps IssueQError to deterministic exit codes", () => {
    const err = new IssueQError("INVALID_STATE_TRANSITION", "bad transition");
    expect(err.exitCode).toBe(ERROR_EXIT_CODE.INVALID_STATE_TRANSITION);
    expect(err.exitCode).toBe(3);

    const timeoutErr = new IssueQError("TIMEOUT", "timed out");
    expect(timeoutErr.exitCode).toBe(1);
  });

  it("wraps responses in okEnvelope", () => {
    const env = okEnvelope({ taskId: "TASK-1" }, 7);
    expect(env.ok).toBe(true);
    expect(env.data.taskId).toBe("TASK-1");
    expect(env.meta.seq).toBe(7);
  });

  it("validates QAReportSchema, RunWaitInputSchema, QaSubmitInputSchema, and CliAdapterTemplateSchema", () => {
    expect(EventTypeSchema.parse("QA_INCONCLUSIVE")).toBe("QA_INCONCLUSIVE");

    const report = QAReportSchema.parse({
      verdict: "FAILED",
      summary: "Unit tests failed",
      defects: [{ file: "src/app.ts", line: 12, message: "Null dereference" }],
    });
    expect(report.verdict).toBe("FAILED");
    expect(report.defects).toHaveLength(1);

    const waitInput = RunWaitInputSchema.parse({ runId: "RUN-1234" });
    expect(waitInput.pollIntervalMs).toBe(150);

    const qaInput = QaSubmitInputSchema.parse({ taskId: "TASK-1" });
    expect(qaInput.timeoutMs).toBe(300_000);
    expect(qaInput.adapter).toBe("mock");

    const cliTemplate = CliAdapterTemplateSchema.parse({
      name: "claude-cli",
      command: "claude",
      args: ["-p", "{{instructions}}"],
    });
    expect(cliTemplate.outputFormat).toBe("text");
    expect(cliTemplate.args).toEqual(["-p", "{{instructions}}"]);
  });
});
