import { describe, expect, it } from "vitest";
import { createTestScope } from "../../../test/helpers.js";
import { IssueQConfigSchema } from "@issueq/protocol";
import { IssueQService } from "@issueq/core";

const scope = createTestScope();
describe("durable speculative evidence and specification", () => {
  it("releases an obsolete claim before PREPARING without leaving the task permanently blocked", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-policy-claimed-")); service.createTask({ id: "T", title: "T" });
    const run = service.createRunRecord({ taskId: "T", role: "prep", adapter: "mock", speculative: true });
    service.updateTask({ taskId: "T", description: "changed before worktree launch" });
    service.finishInterruptedRun(run.id, "CANCELLED", "obsolete claim", "preparation_specification_changed");
    expect(service.getTask("T")).toMatchObject({ status: "READY", retryCount: 0, automation: { paused: false } });
  });
  it("does not treat an unassessed completion as success or count repeated assessments twice", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-policy-assessment-"));
    service.setRuntimeConfig(IssueQConfigSchema.parse({ scheduler: { speculationPolicy: { mode: "measured", minSamples: 3 } } }));
    for (let i = 0; i < 4; i++) {
      const taskId = `T${i}`; service.createTask({ id: taskId, title: taskId });
      const snapshot = service.createSnapshot({ gitCommit: `base${i}`, files: {} });
      const run = service.createRunRecord({ taskId, role: "prep", adapter: "mock", speculative: true, baseSnapshotId: snapshot.id });
      service.transitionTask(taskId, "PREPARING"); service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
      service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "prepared", preparation: { baseSnapshotId: snapshot.id, manifest: { snapshotId: snapshot.id, artifacts: [], read_set: [] } } }); service.applyRunFinalization(run.id);
      service.db.prepare("UPDATE events SET created_at = ? WHERE entity_id = ? AND type = 'RUN_STARTED'").run("2026-12-06T00:00:00.000Z", run.id);
      service.db.prepare("UPDATE events SET created_at = ? WHERE entity_id = ? AND type = 'RUN_COMPLETED'").run("2026-12-06T00:00:00.100Z", run.id);
      if (i < 3) {
        service.validateTaskPreparation(taskId, snapshot.id); service.validateTaskPreparation(taskId, snapshot.id);
        service.events.append({ type: "VALIDATION_FAILED", entityType: "task", entityId: taskId, payload: { baseSnapshotId: snapshot.id } });
      }
    }
    expect(service.speculation.decide(4)).toMatchObject({ samples: 3, invalidatedSamples: 0, medianPrepMs: 100, riskRate: 0.25 });
  });
  it("rejects late successful Prep after a specification move atomically and releases its owner pin", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-policy-late-")); service.createTask({ id: "T", title: "T" });
    const snapshot = service.createSnapshot({ gitCommit: "base", files: {} });
    const run = service.createRunRecord({ taskId: "T", role: "prep", adapter: "mock", speculative: true, baseSnapshotId: snapshot.id });
    service.pinSnapshot(snapshot.id, run.id); service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING"); service.transitionTask("T", "PREPARING");
    service.updateTask({ taskId: "T", acceptanceCriteria: ["changed"] });
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "late", preparation: { baseSnapshotId: snapshot.id, manifest: { snapshotId: snapshot.id, artifacts: [], read_set: [] } } });
    expect(service.applyRunFinalization(run.id).status).toBe("CANCELLED");
    expect(service.getTask("T")).toMatchObject({ status: "READY", retryCount: 0 }); expect(service.getTaskPreparation("T")).toBeNull();
    expect(service.getSnapshot(snapshot.id).refCount).toBe(0); const seq = service.events.getLatestSeq();
    service.applyRunFinalization(run.id); expect(service.events.getLatestSeq()).toBe(seq);
  });
  it("counts the first assessment per Run, survives reopen, and deduplicates decisions", () => {
    const repo = scope.tempDir("issueq-policy-"); const { service } = scope.initWorkspace(repo);
    service.setRuntimeConfig(IssueQConfigSchema.parse({ scheduler: { speculationPolicy: { mode: "measured", minSamples: 3, wasteBudgetMs: 150 } } }));
    for (let i = 0; i < 3; i++) {
      const taskId = `T${i}`; service.createTask({ id: taskId, title: taskId });
      const snapshot = service.createSnapshot({ gitCommit: `base${i}`, files: {} });
      const run = service.createRunRecord({ taskId, role: "prep", adapter: "mock", speculative: true, baseSnapshotId: snapshot.id });
      service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
      service.finishInterruptedRun(run.id, "FAILED", "test", "test");
      service.db.prepare("UPDATE events SET created_at = ? WHERE entity_id = ? AND type = 'RUN_STARTED'").run("2026-12-06T00:00:00.000Z", run.id);
      service.db.prepare("UPDATE events SET created_at = ? WHERE entity_id = ? AND type = 'RUN_FAILED'").run("2026-12-06T00:00:00.100Z", run.id);
    }
    const decision = service.speculation.decide(4); expect(decision).toMatchObject({ effectiveBudget: 1, samples: 3, invalidatedSamples: 3 });
    service.speculation.record(decision); const seq = service.events.getLatestSeq(); service.speculation.record(decision); expect(service.events.getLatestSeq()).toBe(seq);
    const reopened = IssueQService.open(repo); scope.defer(() => reopened.close());
    reopened.setRuntimeConfig(service.loadConfig()); expect(reopened.speculation.decide(4)).toEqual(decision);
  });
  it("invalidates a prepared graph when acceptance changes without any file change, requiring a full reprepare", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-prep-spec-")); service.createTask({ id: "T", title: "T" });
    const snapshot = service.createSnapshot({ gitCommit: "base", files: {} });
    service.transitionTask("T", "PREPARING");
    service.recordPreparedManifest("T", snapshot.id, { artifacts: [{ logicalKey: "plan", kind: "plan", contentPath: "plan.md", dependsOn: [], read_set: [] }] });
    service.transitionTask("T", "PREPARED"); expect(service.validateTaskPreparation("T", snapshot.id).valid).toBe(true);
    service.updateTask({ taskId: "T", acceptanceCriteria: ["new criterion"] });
    expect(service.validateTaskPreparation("T", snapshot.id)).toMatchObject({ valid: false, invalidatedArtifactKeys: ["plan"] });
    expect(service.getTaskPreparation("T")!.reprepare ?? null).toBeNull();
    expect(service.listArtifacts({ taskId: "T" })[0]!.status).toBe("INVALID");
    expect(() => service.recordPreparedManifest("T", snapshot.id, { mode: "patch", expectedHeads: { plan: service.artifactGraph.getHeads("T").plan!.id }, artifacts: [] })).toThrow();
  });
});
