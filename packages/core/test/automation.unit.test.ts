import { describe, expect, it } from "vitest";
import { TaskRecordSchema, WorkflowConfigSchema, IssueQConfigSchema } from "@issueq/protocol";
import { automaticTaskEligible, automationBudgetBlocker, workflowRetryAt } from "@issueq/core";

const now = Date.parse("2026-12-06T00:00:00Z");
const config = WorkflowConfigSchema.parse({ autoQa: true, autoRepair: true, retryBackoffMs: 100, maxBackoffMs: 500 });
const task = TaskRecordSchema.parse({ id: "T", title: "T", description: "", status: "QA_PENDING", priority: 50,
  speculativeAllowed: false, acceptanceCriteria: [], assignedWorktree: null, headCommit: "v1", retryCount: 0,
  createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
  automation: { paused: false, repairAttempts: 0, qaInfraRetries: 0, nextAttemptAt: null, blockedReason: null } });

describe("automatic workflow rules", () => {
  it("requires an enabled role, current commit, unpaused task and expired backoff", () => {
    expect(automaticTaskEligible(task, config, now)).toBe(true);
    expect(automaticTaskEligible({ ...task, headCommit: null }, config, now)).toBe(false);
    expect(automaticTaskEligible(task, WorkflowConfigSchema.parse({}), now)).toBe(false);
    expect(automaticTaskEligible({ ...task, automation: { ...task.automation!, paused: true } }, config, now)).toBe(false);
    const delayed = { ...task, automation: { ...task.automation!, nextAttemptAt: new Date(now + 100).toISOString() } };
    expect(automaticTaskEligible(delayed, config, now)).toBe(false);
    expect(automaticTaskEligible(delayed, config, now + 100)).toBe(true);
  });
  it("bounds independent Repair and QA infrastructure budgets", () => {
    expect(automationBudgetBlocker({ ...task, status: "QA_FAILED", automation: { ...task.automation!, repairAttempts: 2 } }, config)).toBe("repair_budget_exhausted");
    expect(automationBudgetBlocker({ ...task, automation: { ...task.automation!, qaInfraRetries: 2 } }, config)).toBeNull();
    expect(automationBudgetBlocker({ ...task, automation: { ...task.automation!, qaInfraRetries: 3 } }, config)).toBe("qa_infrastructure_budget_exhausted");
  });
  it("caps exponential backoff without overflowing for large attempt counts", () => {
    expect(Date.parse(workflowRetryAt(config, 1, now)) - now).toBe(100);
    expect(Date.parse(workflowRetryAt(config, 2, now)) - now).toBe(200);
    expect(Date.parse(workflowRetryAt(config, 1000, now)) - now).toBe(500);
    expect(Date.parse(workflowRetryAt({ ...config, retryBackoffMs: 0 }, 10, now))).toBe(now);
  });
  it("validates workflow role adapters, capability contracts and Shell instructions", () => {
    expect(() => IssueQConfigSchema.parse({ workflow: { qaAdapter: "missing" } })).toThrow();
    expect(() => IssueQConfigSchema.parse({ workflow: { autoQa: true, qaAdapter: "shell" } })).toThrow();
    expect(() => IssueQConfigSchema.parse({ workflow: { retryBackoffMs: 60001 } })).toThrow();
    expect(() => IssueQConfigSchema.parse({ cliAdapters: [{ name: "coding-only", command: "worker", capabilities: ["coding"] }], workflow: { autoRepair: true, repairAdapter: "coding-only" } })).toThrow();
    expect(IssueQConfigSchema.parse({ workflow: { autoQa: true, qaAdapter: "shell", qaInstructions: "npm test" } }).workflow.qaInstructions).toBe("npm test");
  });
});
