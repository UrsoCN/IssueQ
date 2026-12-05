import { describe, expect, it } from "vitest";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
function fixture() {
  const { service } = scope.initWorkspace(scope.tempDir("issueq-effects-"));
  service.createTask({ id: "A", title: "A", initialStatus: "READY" });
  const snapshot = service.createSnapshot({ gitCommit: "base", files: { "a.ts": "a" } });
  const run = service.createRunRecord({ taskId: "A", role: "coding", adapter: "mock", baseCommit: "base" });
  service.bindRunInput(run.id, "base", snapshot.id);
  service.pinSnapshot(snapshot.id, run.id);
  service.transitionRun(run.id, "STARTING");
  service.transitionRun(run.id, "RUNNING");
  service.transitionTask("A", "ACTION_READY");
  service.transitionTask("A", "EXECUTING");
  const outcome = { runId: run.id, status: "COMPLETED" as const, exitCode: 0, summary: "done", outputCommit: "result",
    snapshot: { kind: "task_result" as const, gitCommit: "result", files: { "a.ts": "b" } } };
  return { service, run, snapshot, outcome };
}

describe("Durable atomic Run effects", () => {
  it.each(["snapshots", "completion_buffer", "tasks"])("rolls back all effects on a %s fault and replays once", (table) => {
    const { service, run, snapshot, outcome } = fixture();
    const eventCount = service.readEvents({ since: 0, limit: 200 }).events.length;
    service.stageRunFinalization(outcome);
    const operation = table === "tasks" ? "UPDATE" : "INSERT";
    service.db.exec(`CREATE TRIGGER inject_fault BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
    expect(() => service.applyRunFinalization(run.id)).toThrow("injected");
    expect(service.getRun(run.id).status).toBe("RUNNING");
    expect(service.getTask("A").status).toBe("EXECUTING");
    expect(service.listCompletionBuffer()).toHaveLength(0);
    expect(service.listSnapshots()).toHaveLength(1);
    expect(service.getSnapshot(snapshot.id).refCount).toBe(1);
    expect(service.readEvents({ since: 0, limit: 200 }).events).toHaveLength(eventCount);
    expect(service.listPendingRunFinalizations()).toHaveLength(1);
    service.db.exec("DROP TRIGGER inject_fault");
    service.applyRunFinalization(run.id);
    service.applyRunFinalization(run.id);
    expect(service.getRun(run.id).status).toBe("COMPLETED");
    expect(service.getTask("A")).toMatchObject({ status: "QA_PENDING", headCommit: "result" });
    expect(service.listCompletionBuffer()).toHaveLength(1);
    expect(service.listSnapshots()).toHaveLength(2);
    expect(service.getSnapshot(snapshot.id).refCount).toBe(0);
    expect(service.listPendingRunFinalizations()).toHaveLength(0);
  });

  it("repairs a legacy terminal Run without overwriting a newer attempt", () => {
    const { service, run, outcome } = fixture();
    service.transitionRun(run.id, "COMPLETED", { outputCommit: "result" });
    service.transitionTask("A", "ACTION_READY", { incrementRetry: true });
    const newer = service.createRunRecord({ taskId: "A", role: "coding", adapter: "mock" });
    service.transitionRun(newer.id, "STARTING");
    service.transitionRun(newer.id, "RUNNING");
    service.transitionTask("A", "EXECUTING");
    service.stageRunFinalization(outcome);
    service.applyRunFinalization(run.id);
    expect(service.getTask("A").status).toBe("EXECUTING");
    expect(service.getTask("A").headCommit).toBeNull();
    expect(service.getRun(newer.id).status).toBe("RUNNING");
  });

  it("rolls back QA Run, verdict, Task and Completion together", () => {
    const { service, outcome } = fixture();
    service.stageRunFinalization(outcome);
    service.applyRunFinalization(outcome.runId);
    const run = service.createRunRecord({ taskId: "A", role: "qa", adapter: "mock", baseCommit: "result" });
    const qa = service.createQARun({ taskId: "A", agentRunId: run.id, targetCommit: "result" });
    service.transitionRun(run.id, "STARTING");
    service.transitionRun(run.id, "RUNNING");
    service.transitionQARun(qa.id, "RUNNING");
    service.updateCompletionQaStatus("A", "RUNNING", "result");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "QA passed", qa: { qaRunId: qa.id, verdict: "PASSED", summary: "passed" } });
    service.db.exec("CREATE TRIGGER inject_fault BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'injected QA'); END;");
    expect(() => service.applyRunFinalization(run.id)).toThrow("injected QA");
    expect(service.getRun(run.id).status).toBe("RUNNING");
    expect(service.getQARun(qa.id)).toMatchObject({ status: "RUNNING", reportedVerdict: null });
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("RUNNING");
    expect(service.getTask("A").status).toBe("QA_PENDING");
    service.db.exec("DROP TRIGGER inject_fault");
    service.applyRunFinalization(run.id);
    service.applyRunFinalization(run.id);
    expect(service.getQARun(qa.id).status).toBe("PASSED");
    expect(service.getTask("A").status).toBe("QA_PASSED");
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("PASSED");
  });

  it("rolls back Prep artifacts, Read Sets, Task and owner pin together", () => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-prep-effects-"));
    service.createTask({ id: "A", title: "A", initialStatus: "READY" });
    const snapshot = service.createSnapshot({ gitCommit: "base", files: { "a.ts": "a" } });
    const run = service.createRunRecord({ taskId: "A", role: "prep", adapter: "mock", baseCommit: "base" });
    service.bindRunInput(run.id, "base", snapshot.id);
    service.pinSnapshot(snapshot.id, run.id);
    service.transitionRun(run.id, "STARTING");
    service.transitionRun(run.id, "RUNNING");
    service.transitionTask("A", "PREPARING");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "prepared", preparation: {
      baseSnapshotId: snapshot.id, manifest: { snapshotId: snapshot.id, artifacts: [{ kind: "plan", contentPath: "archived-plan.md" }], read_set: [{ resourceUri: "a.ts", resourceHash: "a" }] },
    } });
    service.db.exec("CREATE TRIGGER inject_fault BEFORE INSERT ON read_sets BEGIN SELECT RAISE(ABORT, 'injected Prep'); END;");
    expect(() => service.applyRunFinalization(run.id)).toThrow("injected Prep");
    expect(service.getRun(run.id).status).toBe("RUNNING");
    expect(service.getTask("A").status).toBe("PREPARING");
    expect(service.listArtifacts()).toHaveLength(0);
    expect(service.getTaskPreparation("A")).toBeNull();
    expect(service.getSnapshot(snapshot.id).refCount).toBe(1);
    service.db.exec("DROP TRIGGER inject_fault");
    service.applyRunFinalization(run.id);
    service.applyRunFinalization(run.id);
    expect(service.getTask("A").status).toBe("PREPARED");
    expect(service.listArtifacts()).toHaveLength(1);
    expect(service.listReadSets("A")).toHaveLength(1);
    expect(service.getSnapshot(snapshot.id).refCount).toBe(0);
  });
});
