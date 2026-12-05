import { describe, expect, it } from "vitest";
import { IssueQService } from "@issueq/core";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
function fixture() {
  const repo = scope.tempDir("issueq-result-transactions-");
  const { service } = scope.initWorkspace(repo);
  for (const id of ["A", "B", "C"]) service.createTask({ id, title: id });
  service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A" });
  service.addTaskDependency({ taskId: "C", dependsOnTaskId: "B" });
  return { repo, service };
}
function stageResult(service: IssueQService, taskId: string, outputCommit: string, role: "coding" | "repair" = "coding") {
  const run = service.createRunRecord({ taskId, role, adapter: "mock" });
  service.bindRunInput(run.id, role === "repair" ? service.getTask(taskId).headCommit : "root");
  service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
  if (role === "coding") service.transitionTask(taskId, "ACTION_READY");
  service.transitionTask(taskId, role === "coding" ? "EXECUTING" : "REPAIRING");
  service.stageRunFinalization({ runId: run.id, status: "COMPLETED", outputCommit, summary: outputCommit });
  return run.id;
}
function finish(service: IssueQService, taskId: string, output: string) {
  const id = stageResult(service, taskId, output); service.applyRunFinalization(id); return id;
}

describe("atomic dependent result invalidation", () => {
  it("captures a deep action dependency closure without a recursive stack limit", () => {
    const repo = scope.tempDir("issueq-deep-input-");
    const { service } = scope.initWorkspace(repo);
    service.db.transaction(() => {
      const task = service.db.prepare("INSERT INTO tasks (id, title, status, head_commit, created_at, updated_at) VALUES (?, ?, 'QA_PENDING', ?, 'now', 'now')");
      const edge = service.db.prepare("INSERT INTO task_dependencies (task_id, depends_on_task_id, dep_stage, created_at) VALUES (?, ?, 'action', 'now')");
      for (let index = 0; index <= 10_000; index++) {
        task.run(`T${index}`, `T${index}`, `c${index}`);
        if (index > 0) edge.run(`T${index}`, `T${index - 1}`);
      }
    })();
    const input = service.getExecutionInput("T10000", "root");
    expect(input.dependencies).toHaveLength(10_000);
    expect(input.dependencies[0]?.taskId).toBe("T0");
    expect(input.dependencies.at(-1)?.taskId).toBe("T9999");
    expect(input.actionEdges).toHaveLength(10_000);
  });

  it("rolls back upstream publication, descendant invalidation and events together and replays once", () => {
    const { service } = fixture();
    finish(service, "A", "a1"); finish(service, "B", "b1"); finish(service, "C", "c1");
    service.transitionTask("A", "QA_FAILED");
    const repair = stageResult(service, "A", "a2", "repair");
    service.db.exec("CREATE TRIGGER reject_invalidation BEFORE INSERT ON events WHEN NEW.type = 'TASK_RESULT_INVALIDATED' BEGIN SELECT RAISE(ABORT, 'invalidation failed'); END;");
    expect(() => service.applyRunFinalization(repair)).toThrow("invalidation failed");
    expect(service.getTask("A")).toMatchObject({ headCommit: "a1", status: "REPAIRING" });
    expect(service.getRun(repair).status).toBe("RUNNING");
    expect(service.getTask("B")).toMatchObject({ status: "QA_PENDING", result: { valid: true } });
    service.db.exec("DROP TRIGGER reject_invalidation;");
    service.applyRunFinalization(repair); service.applyRunFinalization(repair);
    expect(service.getTask("A").headCommit).toBe("a2");
    for (const taskId of ["B", "C"]) expect(service.getTask(taskId)).toMatchObject({ status: "BLOCKED", result: { valid: false } });
    expect(service.readEvents({ limit: 500, advanceCursor: false }).events.filter(event => event.type === "TASK_RESULT_INVALIDATED")).toHaveLength(2);
  });

  it("keeps a late passing QA historical after dependency invalidation", () => {
    const { service } = fixture();
    finish(service, "A", "a1"); finish(service, "B", "b1");
    const run = service.createRunRecord({ taskId: "B", role: "qa", adapter: "mock" });
    const qa = service.createQARun({ taskId: "B", agentRunId: run.id, targetCommit: "b1" });
    service.transitionQARun(qa.id, "RUNNING");
    service.updateTask({ taskId: "A", headCommit: "a2" });
    service.completeQARun(qa.id, { verdict: "PASSED", summary: "Late success" });
    expect(service.getQARun(qa.id)).toMatchObject({ status: "STALE", reportedVerdict: "PASSED" });
    expect(service.getTask("B").status).toBe("BLOCKED");
    expect(service.listCompletionBuffer().find(entry => entry.taskId === "B")).toMatchObject({ resultValid: false, qaStatus: "STALE" });
    expect(service.checkTaskDependencies("C").blockingReasons).toContainEqual({ taskId: "B", reason: "upstream_result_stale", requiredArtifactType: null });
  });

  it("conservatively invalidates legacy dependent outputs without input provenance across reopen", () => {
    const { service, repo } = fixture();
    finish(service, "A", "a1"); finish(service, "B", "b1");
    service.db.prepare("UPDATE tasks SET result_run_id = NULL WHERE id = 'B'").run();
    service.db.prepare("UPDATE agent_runs SET input_versions_json = NULL WHERE task_id = 'B'").run();
    service.close();
    const reopened = IssueQService.open(repo); scope.defer(() => reopened.close());
    reopened.reconcileResultValidity(); reopened.reconcileResultValidity();
    expect(reopened.getTask("B")).toMatchObject({ status: "BLOCKED", result: { valid: false, reason: "execution_provenance_missing" } });
    expect(() => reopened.updateTask({ taskId: "B", headCommit: "other" })).toThrow("task redo");
    expect(reopened.redoTask({ taskId: "B" })).toMatchObject({ status: "READY", headCommit: null });
  });

  it("repairs a legacy terminal Run output from its durable completion intent before publishing provenance", () => {
    const { service } = fixture();
    const run = stageResult(service, "A", "a1");
    service.transitionRun(run, "COMPLETED");
    service.applyRunFinalization(run);
    expect(service.getRun(run).outputCommit).toBe("a1");
    expect(service.getTask("A")).toMatchObject({ status: "QA_PENDING", headCommit: "a1", result: { runId: run, valid: true } });
  });
});
