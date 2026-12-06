import crypto from "node:crypto";
import {
  IntegrationApproveInputSchema, IntegrationListInputSchema, IntegrationRecordSchema, IntegrationRequestInputSchema,
  IssueQError, QAReportSchema,
  type EventType, type IntegrationApproveInput, type IntegrationDelivery, type IntegrationListInput,
  type IntegrationRecord, type IntegrationRequestInput, type RunFinalization,
} from "@issueq/protocol";
import type { IssueQService } from "./service.js";
import { hasDatabaseTable } from "./schema-cache.js";

const id = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const hash = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Deterministic domain operations only. Git, processes, and delivery receipts belong to Runtime. */
export class IntegrationStore {
  constructor(private readonly service: IssueQService) {}

  private save(record: IntegrationRecord, type: EventType, payload: Record<string, unknown> = {}): IntegrationRecord {
    record.updatedAt = new Date().toISOString();
    const parsed = IntegrationRecordSchema.parse(record);
    this.service.db.prepare("UPDATE integrations SET status = ?, record_json = ?, updated_at = ? WHERE id = ?")
      .run(parsed.status, JSON.stringify(parsed), parsed.updatedAt, parsed.id);
    this.service.events.append({ type, entityType: "integration", entityId: parsed.id, payload: { taskId: parsed.taskId, status: parsed.status, ...payload } });
    return parsed;
  }

  get(integrationId: string): IntegrationRecord {
    const row = this.service.db.prepare("SELECT record_json FROM integrations WHERE id = ?").get(integrationId) as { record_json: string } | undefined;
    if (!row) throw new IssueQError("NOT_FOUND", `Integration not found: ${integrationId}`);
    return IntegrationRecordSchema.parse(JSON.parse(row.record_json));
  }

  list(rawInput: IntegrationListInput = {}): IntegrationRecord[] {
    const input = IntegrationListInputSchema.parse(rawInput);
    if (!hasDatabaseTable(this.service.db, "integrations")) return [];
    const clauses: string[] = []; const args: Array<string | number> = [];
    for (const [column, value] of [["task_id", input.taskId], ["target_ref", input.targetRef], ["status", input.status]] as const) {
      if (value) { clauses.push(`${column} = ?`); args.push(value); }
    }
    return (this.service.db.prepare(`SELECT record_json FROM integrations ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY rowid DESC LIMIT ?`)
      .all(...args, input.limit) as Array<{ record_json: string }>).map(row => IntegrationRecordSchema.parse(JSON.parse(row.record_json)));
  }

  /** No fixed candidate limit in the dispatch/recovery path. */
  pending(): IntegrationRecord[] {
    return (this.service.db.prepare("SELECT record_json FROM integrations WHERE status IN ('QUEUED', 'BUILDING', 'VALIDATING', 'APPROVED', 'DELIVERING') ORDER BY rowid")
      .all() as Array<{ record_json: string }>).map(row => IntegrationRecordSchema.parse(JSON.parse(row.record_json)));
  }

  private bindings(taskId: string): { graphKey: string; dependencyVersions: IntegrationRecord["dependencyVersions"] } {
    const rows = this.service.db.prepare("SELECT task_id, depends_on_task_id, dep_stage, required_artifact_type FROM task_dependencies WHERE dep_stage IN ('action', 'integration') ORDER BY task_id, depends_on_task_id, dep_stage")
      .all() as Array<{ task_id: string; depends_on_task_id: string; dep_stage: string; required_artifact_type: string | null }>;
    const outgoing = new Map<string, typeof rows>();
    for (const edge of rows) { const edges = outgoing.get(edge.task_id) ?? []; edges.push(edge); outgoing.set(edge.task_id, edges); }
    const visited = new Set<string>(); const stack = [taskId];
    while (stack.length) {
      const next = stack.pop()!;
      if (visited.has(next)) continue;
      visited.add(next);
      for (const edge of outgoing.get(next) ?? []) stack.push(edge.depends_on_task_id);
    }
    const dependencyVersions = [...visited].filter(value => value !== taskId).sort().map(dependencyId => {
      const task = this.service.getTask(dependencyId);
      this.service.assertTaskResultCurrent(dependencyId);
      if (!task.headCommit) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Integration dependencies need a current source commit", { taskId: dependencyId });
      return { taskId: dependencyId, sourceCommit: task.headCommit };
    });
    return { graphKey: hash(rows.filter(edge => visited.has(edge.task_id))), dependencyVersions };
  }

  private specificationKey(taskId: string): string {
    return this.service.getTaskSpecificationKey(taskId);
  }

  assertCurrent(record: IntegrationRecord): void {
    const task = this.service.getTask(record.taskId);
    this.service.assertTaskResultCurrent(task.id);
    const qa = this.service.getQARun(record.sourceQaRunId);
    const bindings = this.bindings(task.id);
    if (!["QA_PASSED", "INTEGRATING", "DONE"].includes(task.status) || task.headCommit !== record.sourceCommit ||
      (task.result?.runId ?? null) !== record.sourceRunId || task.currentQaRunId !== record.sourceQaRunId ||
      qa.status !== "PASSED" || qa.targetCommit !== record.sourceCommit || qa.phase !== "task_qa" || qa.specificationKey !== record.specificationKey ||
      this.specificationKey(task.id) !== record.specificationKey || bindings.graphKey !== record.graphKey ||
      hash(bindings.dependencyVersions) !== hash(record.dependencyVersions) ||
      this.service.getExecutionInput(task.id, record.executionInput.rootCommit).inputKey !== record.executionInput.inputKey) {
      throw new IssueQError("DEPENDENCY_UNSATISFIED", "Integration source, specification, QA or dependency graph changed; request a new candidate", { integrationId: record.id });
    }
  }

  request(rawInput: IntegrationRequestInput, context: { rootCommit: string }): IntegrationRecord {
    const input = IntegrationRequestInputSchema.parse(rawInput);
    // Hash user inputs, not volatile current HEAD or hot configuration. Replay returns the original request.
    const requestHash = hash({ taskId: input.taskId, targetRef: input.targetRef ?? null, ciCommand: input.ciCommand ?? null });
    return this.service.db.transaction(() => {
      if (input.idempotencyKey) {
        const row = this.service.db.prepare("SELECT id, request_hash FROM integrations WHERE request_key = ?").get(input.idempotencyKey) as { id: string; request_hash: string } | undefined;
        if (row) {
          if (row.request_hash !== requestHash) throw new IssueQError("INVALID_INPUT", "Idempotency key was used with different integration inputs");
          return this.get(row.id);
        }
      }
      const config = this.service.loadConfig().integration;
      const ciCommand = input.ciCommand ?? config.ciCommand;
      if (!ciCommand) throw new IssueQError("INVALID_INPUT", "Integration requires an explicit CI command (argv)");
      const task = this.service.getTask(input.taskId);
      this.service.assertTaskResultCurrent(task.id);
      if (!["QA_PASSED", "INTEGRATING", "DONE"].includes(task.status) || !task.headCommit || !task.currentQaRunId) {
        throw new IssueQError("INVALID_STATE_TRANSITION", "Integration requires current task QA_PASSED and a source commit");
      }
      const now = new Date().toISOString();
      const executionInput = this.service.getExecutionInput(task.id, task.result?.runId ? this.service.getRun(task.result.runId).inputVersions?.rootCommit ?? context.rootCommit : context.rootCommit);
      const record: IntegrationRecord = {
        id: id("INT"), taskId: task.id, status: "QUEUED", sourceCommit: task.headCommit, sourceRunId: task.result?.runId ?? null,
        sourceQaRunId: task.currentQaRunId, targetRef: input.targetRef ?? config.targetRef, ciCommand, timeoutMs: config.timeoutMs,
        rootCommit: context.rootCommit, executionInput, specificationKey: this.specificationKey(task.id), ...this.bindings(task.id),
        build: null, candidate: null, validation: null, approval: null, delivery: null, failure: null, createdAt: now, updatedAt: now,
      };
      this.assertCurrent(record);
      this.service.db.prepare("INSERT INTO integrations(id, task_id, target_ref, source_commit, status, request_key, request_hash, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(record.id, record.taskId, record.targetRef, record.sourceCommit, record.status, input.idempotencyKey ?? null, requestHash, JSON.stringify(record), now, now);
      return this.save(record, "INTEGRATION_REQUESTED", { sourceCommit: record.sourceCommit, targetRef: record.targetRef });
    }).immediate();
  }

  getPrerequisites(integrationId: string): { blockers: Array<{ taskId: string; reason: string }>; versions: Array<{ taskId: string; sourceCommit: string; deliveredCommit: string; integrationId: string }> } {
    const record = this.get(integrationId);
    const blockers: Array<{ taskId: string; reason: string }> = []; const versions: Array<{ taskId: string; sourceCommit: string; deliveredCommit: string; integrationId: string }> = [];
    for (const dependency of record.dependencyVersions) {
      const row = this.service.db.prepare("SELECT id FROM integrations WHERE task_id = ? AND target_ref = ? AND source_commit = ? AND status = 'DELIVERED' ORDER BY rowid DESC LIMIT 1")
        .get(dependency.taskId, record.targetRef, dependency.sourceCommit) as { id: string } | undefined;
      if (!row) blockers.push({ taskId: dependency.taskId, reason: "upstream_not_delivered" });
      else versions.push({ ...dependency, deliveredCommit: this.get(row.id).delivery!.candidateCommit, integrationId: row.id });
    }
    return { blockers, versions };
  }

  private assertPrerequisites(record: IntegrationRecord): void {
    const { blockers } = this.getPrerequisites(record.id);
    if (blockers.length) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Integration dependencies are not delivered to this target", { blockers });
  }

  claimBuild(integrationId: string, input: { targetCommit: string | null; baseCommit: string; worktreePath: string; logPath: string }): IntegrationRecord {
    return this.service.db.transaction(() => {
      const record = this.get(integrationId);
      if (record.status !== "QUEUED") throw new IssueQError("INVALID_STATE_TRANSITION", "Integration must be QUEUED to claim a build");
      this.assertCurrent(record); this.assertPrerequisites(record);
      const run = this.service.createRunRecord({ taskId: record.taskId, role: "integrator", adapter: "integration-ci", baseCommit: input.baseCommit,
        worktreePath: input.worktreePath, logPath: input.logPath, admissionKey: `integration:${record.id}` });
      record.build = { ...input, runId: run.id }; record.status = "BUILDING";
      if (this.service.getTask(record.taskId).status === "QA_PASSED") this.service.transitionTask(record.taskId, "INTEGRATING", { reason: "integration_claimed" });
      return this.save(record, "INTEGRATION_BUILD_STARTED", { runId: run.id });
    }).immediate();
  }

  publishCandidate(integrationId: string, input: { commit: string; ref: string; files: Record<string, string> }): IntegrationRecord {
    return this.service.db.transaction(() => {
      const record = this.get(integrationId);
      if (record.status !== "BUILDING" || !record.build) throw new IssueQError("INVALID_STATE_TRANSITION", "Integration must be BUILDING to publish a candidate");
      this.assertCurrent(record); this.assertPrerequisites(record);
      const key = hash({ integrationId, sourceCommit: record.sourceCommit, targetCommit: record.build.targetCommit, commit: input.commit, ciCommand: record.ciCommand });
      const snapshot = this.service.createSnapshot({ gitCommit: input.commit, kind: "merge_candidate", files: input.files, metadata: { integrationId, candidateKey: key, targetRef: record.targetRef } });
      this.service.bindRunInput(record.build.runId, input.commit, snapshot.id);
      this.service.pinSnapshotReference(snapshot.id, record.build.runId);
      record.candidate = { key, commit: input.commit, ref: input.ref, snapshotId: snapshot.id, sourceCommit: record.sourceCommit, targetCommit: record.build.targetCommit };
      record.validation = { id: id("CI"), runId: record.build.runId, candidateKey: key, report: null, reportHash: null, completedAt: null };
      this.service.db.prepare("INSERT INTO integration_validations(id, integration_id, run_id, candidate_key, record_json) VALUES (?, ?, ?, ?, ?)")
        .run(record.validation.id, record.id, record.build.runId, key, JSON.stringify(record.validation));
      record.status = "VALIDATING";
      return this.save(record, "INTEGRATION_CANDIDATE_PUBLISHED", { candidateCommit: input.commit, validationId: record.validation.id });
    }).immediate();
  }

  forRun(runId: string): IntegrationRecord | null {
    const row = this.service.db.prepare("SELECT id FROM integrations WHERE json_extract(record_json, '$.build.runId') = ?").get(runId) as { id: string } | undefined;
    return row ? this.get(row.id) : null;
  }

  /** Called inside Run finalization's transaction; immutable actual CI result survives stale source versions. */
  completeValidation(runId: string, outcome: RunFinalization): void {
    const record = this.forRun(runId);
    if (!record) {
      if (outcome.integration) throw new IssueQError("INVALID_INPUT", "CI finalization does not own an integration");
      return;
    }
    if (!record.validation || !record.candidate) {
      this.fail(record.id, outcome.reason ?? "candidate_build_interrupted", { summary: outcome.summary }); return;
    }
    if (record.validation.completedAt) return;
    if (outcome.integration && (outcome.integration.integrationId !== record.id || outcome.integration.validationId !== record.validation.id || outcome.integration.candidateKey !== record.candidate.key)) {
      throw new IssueQError("INVALID_INPUT", "CI finalization binding does not match its candidate");
    }
    const report = QAReportSchema.parse(outcome.integration?.report ?? { verdict: "INCONCLUSIVE", summary: outcome.summary });
    if (report.verdict === "PASSED" && outcome.status !== "COMPLETED") throw new IssueQError("INVALID_INPUT", "Only a completed CI run can report PASSED");
    record.validation.report = report; record.validation.reportHash = hash(report); record.validation.completedAt = new Date().toISOString();
    this.service.db.prepare("UPDATE integration_validations SET record_json = ? WHERE id = ?").run(JSON.stringify(record.validation), record.validation.id);
    try { this.assertCurrent(record); record.status = report.verdict === "PASSED" ? "WAITING_APPROVAL" : "FAILED"; }
    catch (error) { if (!(error instanceof IssueQError)) throw error; record.status = "STALE"; record.failure = { reason: error.message, details: {} }; }
    if (record.status === "FAILED") record.failure = { reason: "candidate_ci_failed", details: { report } };
    this.save(record, "INTEGRATION_VALIDATED", { validationId: record.validation.id, report, candidateCommit: record.candidate.commit });
  }

  approve(rawInput: IntegrationApproveInput): IntegrationRecord {
    const input = IntegrationApproveInputSchema.parse(rawInput);
    return this.service.db.transaction(() => {
      const record = this.get(input.integrationId);
      this.assertCurrent(record); this.assertPrerequisites(record);
      if (!record.candidate || record.candidate.commit !== input.candidateCommit || record.validation?.id !== input.validationId) throw new IssueQError("INVALID_INPUT", "Approval must match the exact candidate and validation");
      if (record.approval) {
        if (record.approval.approver !== input.approver) throw new IssueQError("INVALID_INPUT", "Candidate already has a different approver");
        return record;
      }
      if (record.status !== "WAITING_APPROVAL" || record.validation.report?.verdict !== "PASSED" || !record.validation.reportHash) throw new IssueQError("INVALID_STATE_TRANSITION", "Integration must be WAITING_APPROVAL with successful CI");
      record.approval = { id: id("APPROVAL"), approver: input.approver, sourceCommit: record.sourceCommit, targetCommit: record.candidate.targetCommit,
        candidateKey: record.candidate.key, candidateCommit: record.candidate.commit, validationId: record.validation.id, reportHash: record.validation.reportHash, createdAt: new Date().toISOString() };
      this.service.db.prepare("INSERT INTO integration_approvals(id, integration_id, validation_id, record_json) VALUES (?, ?, ?, ?)")
        .run(record.approval.id, record.id, record.validation.id, JSON.stringify(record.approval));
      record.status = "APPROVED";
      return this.save(record, "INTEGRATION_APPROVED", { approval: record.approval });
    }).immediate();
  }

  stageDelivery(integrationId: string, input: { checkoutPaths: string[] }): IntegrationDelivery {
    return this.service.db.transaction(() => {
      const record = this.get(integrationId);
      if (record.delivery) return record.delivery;
      this.assertCurrent(record); this.assertPrerequisites(record);
      if (record.status !== "APPROVED" || !record.approval || !record.candidate || !record.validation ||
        record.approval.candidateKey !== record.candidate.key || record.approval.validationId !== record.validation.id || record.approval.reportHash !== record.validation.reportHash) {
        throw new IssueQError("INVALID_STATE_TRANSITION", "Delivery requires a current exact candidate approval");
      }
      record.delivery = { integrationId, expectedTargetCommit: record.candidate.targetCommit, candidateCommit: record.candidate.commit,
        targetRef: record.targetRef, receiptRef: `refs/issueq/deliveries/${integrationId}`, checkoutPaths: input.checkoutPaths, appliedAt: null, snapshotId: null };
      this.service.db.prepare("INSERT INTO integration_deliveries(integration_id, record_json) VALUES (?, ?)").run(integrationId, JSON.stringify(record.delivery));
      record.status = "DELIVERING";
      this.save(record, "INTEGRATION_DELIVERY_STAGED", { delivery: record.delivery });
      return record.delivery;
    }).immediate();
  }

  /** Runtime must prove the receipt-backed Git side effect first. Never rewrite a newer Task result. */
  applyDelivery(integrationId: string, input: { files: Record<string, string> }): IntegrationRecord {
    return this.service.db.transaction(() => {
      const record = this.get(integrationId);
      if (record.delivery?.appliedAt) return record;
      if (record.status !== "DELIVERING" || !record.delivery) throw new IssueQError("INVALID_STATE_TRANSITION", "Delivery intent is missing");
      const snapshot = this.service.createSnapshot({ gitCommit: record.delivery.candidateCommit, kind: "repository", files: input.files,
        metadata: { integrationId, targetRef: record.targetRef, sourceCommit: record.sourceCommit } });
      record.delivery.snapshotId = snapshot.id; record.delivery.appliedAt = new Date().toISOString();
      record.status = "DELIVERED";
      this.service.db.prepare("UPDATE integration_deliveries SET record_json = ? WHERE integration_id = ?").run(JSON.stringify(record.delivery), integrationId);
      let current = true;
      try { this.assertCurrent(record); } catch (error) { if (!(error instanceof IssueQError)) throw error; current = false; }
      const task = this.service.getTask(record.taskId);
      if (current && task.status === "INTEGRATING") this.service.transitionTask(task.id, "DONE", { reason: "integration_delivered", extraPayload: { integrationId, targetRef: record.targetRef } });
      return this.save(record, "INTEGRATION_DELIVERED", { delivery: record.delivery });
    }).immediate();
  }

  fail(integrationId: string, reason: string, details: Record<string, unknown> = {}, stale = false): IntegrationRecord {
    return this.service.db.transaction(() => {
      const record = this.get(integrationId);
      if (record.status === "DELIVERED") return record;
      record.status = stale ? "STALE" : "FAILED"; record.failure = { reason, details };
      return this.save(record, "INTEGRATION_FAILED", { reason, details });
    })();
  }
}
