import { describe, expect, it } from "vitest";
import { IssueQService } from "@issueq/core";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
const target = "refs/heads/issueq/integration";
function fixture() {
  const repo = scope.tempDir("issueq-integration-store-");
  const { service } = scope.initWorkspace(repo);
  for (const id of ["A", "B"]) {
    service.createTask({ id, title: id, acceptanceCriteria: ["tests pass"] });
    const run = service.createRunRecord({ taskId: id, role: "coding", adapter: "mock" });
    service.bindRunInput(run.id, "root");
    service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
    service.transitionTask(id, "ACTION_READY"); service.transitionTask(id, "EXECUTING");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", outputCommit: `${id.toLowerCase()}1`, summary: "coded" });
    service.applyRunFinalization(run.id);
    const qa = service.createQARun({ taskId: id, targetCommit: `${id.toLowerCase()}1` });
    service.transitionQARun(qa.id, "RUNNING");
    service.completeQARun(qa.id, { verdict: "PASSED", summary: "verified" });
  }
  return { repo, service };
}
function request(service: IssueQService, taskId = "A", idempotencyKey?: string) {
  return service.integrations.request({ taskId, targetRef: target, ciCommand: ["node", "test.mjs"], idempotencyKey }, { rootCommit: "root" });
}
function candidate(service: IssueQService, id: string, commit = "candidate") {
  service.integrations.claimBuild(id, { targetCommit: "root", baseCommit: "root", worktreePath: `/tmp/worktree-${id}`, logPath: `/tmp/log-${id}` });
  return service.integrations.publishCandidate(id, { commit, ref: `refs/issueq/integrations/${id}`, files: { "test.mjs": "hash" } });
}
function validate(service: IssueQService, id: string, verdict: "PASSED" | "FAILED" = "PASSED") {
  const record = service.integrations.get(id);
  const runId = record.build!.runId;
  service.transitionRun(runId, "STARTING"); service.transitionRun(runId, "RUNNING");
  service.stageRunFinalization({ runId, status: verdict === "PASSED" ? "COMPLETED" : "FAILED", summary: "CI", integration: {
    integrationId: id, validationId: record.validation!.id, candidateKey: record.candidate!.key,
    report: { verdict, summary: "CI", details: { exitCode: verdict === "PASSED" ? 0 : 1 } },
  } });
  service.applyRunFinalization(runId);
  return service.integrations.get(id);
}

describe("independent integration domain", () => {
  it("requires QA for the actual task specification, not just an unchanged source commit", () => {
    const { service } = fixture();
    service.updateTask({ taskId: "A", acceptanceCriteria: ["new untested criterion"] });
    expect(() => request(service)).toThrow("specification");
    const qaId = service.getTask("B").currentQaRunId!;
    service.db.prepare("UPDATE qa_runs SET specification_key = NULL WHERE id = ?").run(qaId);
    expect(() => request(service, "B")).toThrow("specification");
  });
  it("persists and idempotently replays a source-bound request across reopen", () => {
    const { repo, service } = fixture();
    const record = request(service, "A", "request-a");
    expect(record).toMatchObject({ status: "QUEUED", taskId: "A", sourceCommit: "a1", targetRef: target, sourceRunId: service.getTask("A").result?.runId });
    expect(request(service, "A", "request-a").id).toBe(record.id);
    expect(() => service.integrations.request({ taskId: "A", targetRef: target, ciCommand: ["different"], idempotencyKey: "request-a" }, { rootCommit: "root" })).toThrow("Idempotency");
    service.close();
    const reopened = IssueQService.open(repo); scope.defer(() => reopened.close());
    expect(reopened.integrations.list({ taskId: "A" })).toHaveLength(1);
    expect(reopened.integrations.get(record.id).sourceQaRunId).toBeTruthy();
  });

  it("requires current task QA and explicit CI and validates target refs", () => {
    const { service } = fixture();
    service.updateTask({ taskId: "A", status: "BLOCKED" });
    expect(() => request(service)).toThrow();
    expect(() => service.integrations.request({ taskId: "B" }, { rootCommit: "root" })).toThrow("CI command");
    expect(() => service.integrations.request({ taskId: "B", targetRef: "refs/heads/../main", ciCommand: ["true"] }, { rootCommit: "root" })).toThrow();
  });

  it("binds approval to the exact candidate and successful immutable CI result", () => {
    const { service } = fixture();
    const record = request(service);
    const prepared = candidate(service, record.id);
    expect(prepared).toMatchObject({ status: "VALIDATING", candidate: { sourceCommit: "a1", targetCommit: "root" } });
    expect(() => service.integrations.approve({ integrationId: record.id, candidateCommit: "candidate", validationId: prepared.validation!.id, approver: "reviewer" })).toThrow("WAITING_APPROVAL");
    const checked = validate(service, record.id);
    expect(checked.status).toBe("WAITING_APPROVAL");
    expect(() => service.integrations.approve({ integrationId: record.id, candidateCommit: "old", validationId: checked.validation!.id, approver: "reviewer" })).toThrow("candidate");
    const input = { integrationId: record.id, candidateCommit: "candidate", validationId: checked.validation!.id, approver: "reviewer" };
    const approved = service.integrations.approve(input);
    expect(approved).toMatchObject({ status: "APPROVED", approval: { sourceCommit: "a1", targetCommit: "root", validationId: checked.validation!.id } });
    expect(service.integrations.approve(input).approval?.id).toBe(approved.approval?.id);
    expect(service.getSnapshot(prepared.candidate!.snapshotId).refCount).toBe(0);
  });

  it("atomically rolls back Run finalization and candidate CI projection on failure", () => {
    const { service } = fixture();
    const record = request(service); const prepared = candidate(service, record.id);
    service.db.exec("CREATE TRIGGER reject_validation BEFORE INSERT ON events WHEN NEW.type = 'INTEGRATION_VALIDATED' BEGIN SELECT RAISE(ABORT, 'CI projection failed'); END;");
    expect(() => validate(service, record.id)).toThrow("CI projection failed");
    expect(service.getRun(prepared.build!.runId).status).toBe("RUNNING");
    expect(service.integrations.get(record.id).status).toBe("VALIDATING");
    expect(service.getSnapshot(prepared.candidate!.snapshotId).refCount).toBe(1);
    service.db.exec("DROP TRIGGER reject_validation;");
    service.applyRunFinalization(prepared.build!.runId);
    expect(service.integrations.get(record.id).status).toBe("WAITING_APPROVAL");
  });

  it("rejects stale source/specification/graph bindings and failed CI", () => {
    const { service } = fixture();
    const record = request(service); candidate(service, record.id); validate(service, record.id, "FAILED");
    expect(service.integrations.get(record.id).status).toBe("FAILED");
    expect(() => service.integrations.approve({ integrationId: record.id, candidateCommit: "candidate", validationId: service.integrations.get(record.id).validation!.id, approver: "reviewer" })).toThrow();
    const retry = request(service); candidate(service, retry.id, "candidate2"); const checked = validate(service, retry.id);
    service.updateTask({ taskId: "A", acceptanceCriteria: ["new criterion"] });
    expect(() => service.integrations.approve({ integrationId: retry.id, candidateCommit: "candidate2", validationId: checked.validation!.id, approver: "reviewer" })).toThrow("changed");
  });

  it("waits for matching upstream delivery on the same target and retires each intent once", () => {
    const { service } = fixture();
    service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A", depStage: "integration" });
    const b = request(service, "B");
    expect(service.integrations.getPrerequisites(b.id).blockers).toContainEqual(expect.objectContaining({ taskId: "A", reason: "upstream_not_delivered" }));
    expect(() => candidate(service, b.id)).toThrow("dependencies");
    const a = request(service); candidate(service, a.id); const checked = validate(service, a.id);
    service.integrations.approve({ integrationId: a.id, candidateCommit: "candidate", validationId: checked.validation!.id, approver: "reviewer" });
    const intent = service.integrations.stageDelivery(a.id, { checkoutPaths: [] });
    expect(intent).toMatchObject({ expectedTargetCommit: "root", candidateCommit: "candidate", appliedAt: null });
    service.integrations.applyDelivery(a.id, { files: { "a.txt": "hash" } });
    service.integrations.applyDelivery(a.id, { files: { "a.txt": "hash" } });
    expect(service.getTask("A").status).toBe("DONE");
    expect(service.integrations.getPrerequisites(b.id)).toMatchObject({ blockers: [], versions: [{ taskId: "A", sourceCommit: "a1", deliveredCommit: "candidate", integrationId: a.id }] });
    expect(service.listSnapshots(50).filter(snapshot => snapshot.manifest.metadata?.["integrationId"] === a.id && snapshot.kind === "repository")).toHaveLength(1);
  });

  it("replays the original idempotent request even after its specification changes", () => {
    const { service } = fixture();
    const first = request(service, "A", "stable-input");
    service.updateTask({ taskId: "A", acceptanceCriteria: ["different"] });
    expect(request(service, "A", "stable-input")).toEqual(first);
    expect(() => candidate(service, first.id)).toThrow("changed");
    expect(service.listActiveRuns()).toHaveLength(0);
  });

  it("keeps historical CI but does not approve a stale source, and rejects wrong run bindings atomically", () => {
    const { service } = fixture();
    const first = request(service); const prepared = candidate(service, first.id);
    const runId = prepared.build!.runId;
    service.transitionRun(runId, "STARTING"); service.transitionRun(runId, "RUNNING");
    service.stageRunFinalization({ runId, status: "COMPLETED", summary: "CI", integration: {
      integrationId: first.id, validationId: "wrong-validation", candidateKey: prepared.candidate!.key,
      report: { verdict: "PASSED", summary: "CI" },
    } });
    expect(() => service.applyRunFinalization(runId)).toThrow("binding");
    expect(service.getRun(runId).status).toBe("RUNNING");
    expect(service.getSnapshot(prepared.candidate!.snapshotId).refCount).toBe(1);
  });

  it("records stale actual validation without allowing approval or delivery", () => {
    const { service } = fixture();
    const first = request(service); candidate(service, first.id);
    service.updateTask({ taskId: "A", description: "changed after build" });
    const record = validate(service, first.id);
    expect(record).toMatchObject({ status: "STALE", validation: { report: { verdict: "PASSED" } } });
    expect(() => service.integrations.stageDelivery(first.id, { checkoutPaths: [] })).toThrow();
    expect(service.getSnapshot(record.candidate!.snapshotId).refCount).toBe(0);
  });

  it("requires matching delivery for action dependencies too, and supports a second target for DONE sources", () => {
    const { service } = fixture();
    service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A", depStage: "action" });
    // Adding an action edge invalidates B; replace the fixture's result with current input provenance.
    service.redoTask({ taskId: "B" });
    const run = service.createRunRecord({ taskId: "B", role: "coding", adapter: "mock" });
    service.bindRunInput(run.id, "root"); service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
    service.transitionTask("B", "ACTION_READY"); service.transitionTask("B", "EXECUTING");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", outputCommit: "b2", summary: "new" }); service.applyRunFinalization(run.id);
    const qa = service.createQARun({ taskId: "B", targetCommit: "b2" }); service.transitionQARun(qa.id, "RUNNING"); service.completeQARun(qa.id, { verdict: "PASSED", summary: "verified" });
    const b = request(service, "B");
    expect(service.integrations.getPrerequisites(b.id).blockers).toHaveLength(1);
    const a = request(service); candidate(service, a.id); const checked = validate(service, a.id);
    service.integrations.approve({ integrationId: a.id, candidateCommit: "candidate", validationId: checked.validation!.id, approver: "reviewer" });
    service.integrations.stageDelivery(a.id, { checkoutPaths: [] }); service.integrations.applyDelivery(a.id, { files: {} });
    const second = service.integrations.request({ taskId: "A", targetRef: "refs/heads/other", ciCommand: ["true"] }, { rootCommit: "root" });
    expect(second.status).toBe("QUEUED"); expect(service.getTask("A").status).toBe("DONE");
    const otherB = service.integrations.request({ taskId: "B", targetRef: "refs/heads/other", ciCommand: ["true"] }, { rootCommit: "root" });
    expect(service.integrations.getPrerequisites(otherB.id).blockers).toHaveLength(1);
    expect(service.integrations.getPrerequisites(b.id).blockers).toHaveLength(0);
  });
});
