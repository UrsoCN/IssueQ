import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { IssueQService } from "@issueq/core";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
function setup() {
  const repo = scope.tempDir("issueq-core-automation-");
  const { service } = scope.initWorkspace(repo);
  fs.writeFileSync(service.paths.configPath, JSON.stringify({ workflow: { autoQa: true, autoRepair: true, retryBackoffMs: 0 } }));
  service.createTask({ id: "T", title: "T" });
  service.transitionTask("T", "ACTION_READY");
  service.transitionTask("T", "EXECUTING");
  service.transitionTask("T", "QA_PENDING", { headCommit: "v1" });
  return { repo, service };
}
function finishQa(service: IssueQService, verdict: "FAILED" | "INCONCLUSIVE") {
  const run = service.createRunRecord({ taskId: "T", role: "qa", adapter: "mock", baseCommit: "v1", automatic: true });
  service.transitionRun(run.id, "STARTING");
  service.transitionRun(run.id, "RUNNING");
  const qa = service.createQARun({ taskId: "T", targetCommit: "v1", agentRunId: run.id });
  service.transitionQARun(qa.id, "RUNNING");
  service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "QA", qa: { qaRunId: qa.id, verdict, summary: "QA",
    report: { verdict, summary: "QA", defects: [{ message: "Persistent defect" }] } } });
  service.applyRunFinalization(run.id);
  return { run, qa };
}

describe("durable automatic workflow state", () => {
  it("does not consume QA retry budget twice after finalization replay or database reopen", () => {
    const { service, repo } = setup();
    const { run, qa } = finishQa(service, "INCONCLUSIVE");
    service.applyRunFinalization(run.id);
    service.completeQARun(qa.id, { verdict: "FAILED", summary: "Late conflicting callback" });
    service.close();
    const reopened = IssueQService.open(repo);
    scope.defer(() => reopened.close());
    reopened.applyRunFinalization(run.id);
    expect(reopened.getTask("T")).toMatchObject({ status: "QA_PENDING", automation: { qaInfraRetries: 1, repairAttempts: 0 } });
    expect(reopened.getQARun(qa.id)).toMatchObject({ reportedVerdict: "INCONCLUSIVE", report: { defects: [{ message: "Persistent defect" }] } });
  });

  it("claims a Repair attempt atomically with its Run and rolls back the budget if persistence fails", () => {
    const { service } = setup();
    finishQa(service, "FAILED");
    service.db.exec("CREATE TRIGGER reject_run BEFORE INSERT ON events WHEN NEW.type = 'RUN_CREATED' BEGIN SELECT RAISE(ABORT, 'claim failed'); END;");
    expect(() => service.createRunRecord({ taskId: "T", role: "repair", adapter: "mock", automatic: true })).toThrow("claim failed");
    expect(service.getTask("T").automation?.repairAttempts).toBe(0);
    service.db.exec("DROP TRIGGER reject_run;");
    const repair = service.createRunRecord({ taskId: "T", role: "repair", adapter: "mock", automatic: true });
    expect(repair.automatic).toBe(true);
    expect(service.getTask("T").automation?.repairAttempts).toBe(1);
    expect(() => service.createRunRecord({ taskId: "T", role: "repair", adapter: "mock", automatic: true })).toThrow("active worker");
    expect(service.getTask("T").automation?.repairAttempts).toBe(1);
  });

  it("rejects paused or mismatched automatic claims even outside the scheduler", () => {
    const { service } = setup();
    expect(() => service.createRunRecord({ taskId: "T", role: "repair", adapter: "mock", automatic: true })).toThrow();
    service.pauseTaskAutomation("T");
    expect(() => service.createRunRecord({ taskId: "T", role: "qa", adapter: "mock", automatic: true })).toThrow("paused");
  });

  it("rejects reset while a worker is active and requires reset after budget exhaustion", () => {
    const { service } = setup();
    const run = service.createRunRecord({ taskId: "T", role: "qa", adapter: "mock", automatic: true });
    service.controlTaskAutomation({ taskId: "T", operation: "pause" });
    expect(() => service.controlTaskAutomation({ taskId: "T", operation: "reset" })).toThrow("active");
    service.transitionRun(run.id, "FAILED");
    service.controlTaskAutomation({ taskId: "T", operation: "reset" });
    finishQa(service, "FAILED");
    service.db.prepare("UPDATE tasks SET repair_attempts = 2 WHERE id = 'T'").run();
    service.reconcileAutomationBudgets();
    expect(() => service.controlTaskAutomation({ taskId: "T", operation: "resume" })).toThrow("budget");
    expect(service.getTask("T").automation?.repairAttempts).toBe(2);
  });

  it("accounts for an active QA failure while dispatch is paused", () => {
    const { service } = setup();
    const run = service.createRunRecord({ taskId: "T", role: "qa", adapter: "mock", automatic: true });
    service.transitionRun(run.id, "STARTING");
    service.transitionRun(run.id, "RUNNING");
    const qa = service.createQARun({ taskId: "T", targetCommit: "v1", agentRunId: run.id });
    service.transitionQARun(qa.id, "RUNNING");
    service.controlTaskAutomation({ taskId: "T", operation: "pause" });
    service.stageRunFinalization({ runId: run.id, status: "FAILED", summary: "Infrastructure unavailable", qa: { qaRunId: qa.id, verdict: "INCONCLUSIVE", summary: "Infrastructure unavailable" } });
    service.applyRunFinalization(run.id);
    expect(service.getTask("T")).toMatchObject({ automation: { paused: true, qaInfraRetries: 1 } });
  });
});
