import {
  ResourceUsageSampleSchema, WorkflowMetricsInputSchema, TokenUsageSchema,
  type AgentRole, type AgentRunStatus, type ResourceUsageSample, type TaskStatus,
  type WorkflowMetricsInput, type WorkflowMetricsOutput,
} from "@issueq/protocol";
import type { IssueQService } from "./service.js";

interface EventRow { seq: number; type: string; entity_type: string; entity_id: string; payload_json: string; created_at: string }
interface Ledger { state: string; since: number; milliseconds: Record<string, number>; incomplete: boolean }
const time = (value: string): number => Date.parse(value);
const duration = (start: number, end: number): number | null => Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
const cost = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
function advance(ledger: Ledger, at: number, next: string): void {
  const elapsed = duration(ledger.since, at);
  if (elapsed === null || at < ledger.since) ledger.incomplete = true;
  else ledger.milliseconds[ledger.state] = (ledger.milliseconds[ledger.state] ?? 0) + elapsed;
  ledger.state = next; ledger.since = at;
}

/** Read-only evidence projections; repeated queries/restarts never spend usage twice. */
export class WorkflowMetrics {
  constructor(private readonly service: IssueQService) {}

  sampleResources(raw: ResourceUsageSample): void {
    const sample = ResourceUsageSampleSchema.parse(raw);
    this.service.db.transaction(() => {
      const previous = this.service.db.prepare("SELECT payload_json FROM events WHERE type = 'RESOURCE_USAGE_SAMPLED' ORDER BY seq DESC LIMIT 1").get() as { payload_json: string } | undefined;
      if (previous?.payload_json === JSON.stringify(sample)) return;
      this.service.events.append({ type: "RESOURCE_USAGE_SAMPLED", entityType: "workflow", entityId: "resources", payload: sample });
    }).immediate();
  }

  query(raw: WorkflowMetricsInput = {}): WorkflowMetricsOutput {
    const input = WorkflowMetricsInputSchema.parse(raw);
    const { service } = this;
    if (input.taskId) service.getTask(input.taskId);
    return service.db.transaction(() => {
      const asOf = new Date().toISOString(); const now = time(asOf);
      const taskRows = service.db.prepare(`SELECT id, status, created_at FROM tasks ${input.taskId ? "WHERE id = ?" : ""} ORDER BY rowid`).all(...(input.taskId ? [input.taskId] : [])) as Array<{ id: string; status: TaskStatus; created_at: string }>;
      const taskIds = new Set(taskRows.map(task => task.id));
      const ledgers = new Map(taskRows.map(task => [task.id, { state: "READY", since: time(task.created_at), milliseconds: {}, incomplete: !Number.isFinite(time(task.created_at)) } as Ledger]));
      const delivered = new Map<string, number>();
      const runs = service.db.prepare(`SELECT id, task_id, role, status, created_at, result_json FROM agent_runs ${input.taskId ? "WHERE task_id = ?" : ""} ORDER BY rowid`).all(...(input.taskId ? [input.taskId] : [])) as Array<{ id: string; task_id: string; role: AgentRole; status: AgentRunStatus; created_at: string; result_json: string | null }>;
      const runIds = new Set(runs.map(run => run.id));
      const starts = new Map<string, number>(); const ends = new Map<string, number>(); const active = new Set<string>();
      const usageEvidence = new Map<string, Record<string, unknown>>();
      const integrations = service.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'integrations'").get() ? service.db.prepare(`SELECT id, task_id, status, created_at FROM integrations ${input.taskId ? "WHERE task_id = ?" : ""} ORDER BY rowid`).all(...(input.taskId ? [input.taskId] : [])) as Array<{ id: string; task_id: string; status: string; created_at: string }> : [];
      const integrationLedgers = new Map(integrations.map(record => [record.id, { state: "queued", since: time(record.created_at), milliseconds: {}, incomplete: false } as Ledger]));
      const integrationDelivery = new Map<string, number>();
      const integrationStages: Record<string, string> = { INTEGRATION_REQUESTED: "queued", INTEGRATION_BUILD_STARTED: "build", INTEGRATION_CANDIDATE_PUBLISHED: "ci", INTEGRATION_VALIDATED: "approval_wait", INTEGRATION_APPROVED: "delivery", INTEGRATION_DELIVERY_STAGED: "delivery", INTEGRATION_DELIVERED: "terminal", INTEGRATION_FAILED: "terminal" };
      const result: WorkflowMetricsOutput = { version: 1, asOf, taskId: input.taskId ?? null, totals: { runs: runs.length, completed: 0, failed: 0, cancelled: 0, timedOut: 0,
        inputTokens: null, outputTokens: null, usageReportedRuns: 0, usageMissingRuns: 0, reportedCostUsd: null, costReportedRuns: 0, costMissingRuns: 0,
        artifactsCreated: 0, artifactsReused: 0, artifactsInvalidated: 0, repreparations: 0, resultInvalidations: 0 },
        peaks: { trackedRuns: 0, sampledWorktrees: null, sampledArtifactBytes: null, resourceSamples: 0, resourceScope: "repository" }, tasks: [], runs: [], integrations: [] };
      const events = service.db.prepare(`SELECT seq, type, entity_type, entity_id, payload_json, created_at FROM events WHERE
        type IN ('TASK_CREATED','TASK_STATE_CHANGED','TASK_RESULT_INVALIDATED','RUN_CREATED','RUN_STARTED','RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','RUN_TIMEOUT','RUN_USAGE_REPORTED','PREPARATION_COMPLETED','VALIDATION_FAILED','RESOURCE_USAGE_SAMPLED')
        OR type LIKE 'INTEGRATION_%' ORDER BY seq`).all() as EventRow[];
      for (const event of events) {
        const payload = JSON.parse(event.payload_json) as Record<string, unknown>; const at = time(event.created_at);
        if (event.type === "RESOURCE_USAGE_SAMPLED") {
          const parsed = ResourceUsageSampleSchema.safeParse(payload); if (!parsed.success) continue;
          result.peaks.resourceSamples++;
          result.peaks.sampledWorktrees = Math.max(result.peaks.sampledWorktrees ?? 0, parsed.data.worktrees);
          if (parsed.data.artifactBytes !== undefined) result.peaks.sampledArtifactBytes = Math.max(result.peaks.sampledArtifactBytes ?? 0, parsed.data.artifactBytes);
        }
        if (event.entity_type === "task" && taskIds.has(event.entity_id)) {
          const ledger = ledgers.get(event.entity_id)!;
          if (event.type === "TASK_CREATED") ledger.state = String(payload["status"] ?? "READY");
          if (event.type === "TASK_STATE_CHANGED" && typeof payload["to"] === "string") {
            advance(ledger, at, payload["to"]);
            if (payload["to"] === "REPREPARING" && payload["from"] !== "REPREPARING") result.totals.repreparations++;
          }
          if (event.type === "TASK_RESULT_INVALIDATED") result.totals.resultInvalidations++;
          if (event.type === "PREPARATION_COMPLETED") {
            const created = cost(payload["artifactCount"]); const reused = cost(payload["reusedArtifactCount"]);
            result.totals.artifactsCreated += created ?? 0; result.totals.artifactsReused += reused ?? 0;
          }
          if (event.type === "VALIDATION_FAILED" && Array.isArray(payload["invalidatedArtifactKeys"])) result.totals.artifactsInvalidated += payload["invalidatedArtifactKeys"].length;
        }
        if (event.entity_type === "agent_run" && runIds.has(event.entity_id)) {
          if (event.type === "RUN_USAGE_REPORTED") usageEvidence.set(event.entity_id, { ...usageEvidence.get(event.entity_id), ...payload });
          if (event.type === "RUN_CREATED") active.add(event.entity_id);
          if (event.type === "RUN_STARTED") { if (!starts.has(event.entity_id)) starts.set(event.entity_id, at); active.add(event.entity_id); }
          if (["RUN_COMPLETED", "RUN_FAILED", "RUN_CANCELLED", "RUN_TIMEOUT"].includes(event.type)) { if (!ends.has(event.entity_id)) ends.set(event.entity_id, at); active.delete(event.entity_id); }
          result.peaks.trackedRuns = Math.max(result.peaks.trackedRuns, active.size);
        }
        if (event.type === "INTEGRATION_DELIVERED" && typeof payload["taskId"] === "string" && taskIds.has(payload["taskId"]) && !delivered.has(payload["taskId"])) delivered.set(payload["taskId"], at);
        const integration = integrationLedgers.get(event.entity_id);
        if (event.entity_type === "integration" && integration && integrationStages[event.type]) {
          const stage = event.type === "INTEGRATION_VALIDATED" && payload["status"] !== "WAITING_APPROVAL"
            ? "terminal" : integrationStages[event.type]!;
          advance(integration, at, stage);
          if (event.type === "INTEGRATION_DELIVERED") integrationDelivery.set(event.entity_id, at);
        }
      }
      result.tasks = taskRows.map(task => {
        const ledger = ledgers.get(task.id)!;
        if (ledger.state !== task.status) ledger.incomplete = true;
        if (!["DONE", "CANCELLED", "SPECULATIVE_DISCARDED"].includes(task.status)) advance(ledger, now, ledger.state);
        return { taskId: task.id, status: task.status, stateMs: ledger.milliseconds, deliveredMs: delivered.has(task.id) ? duration(time(task.created_at), delivered.get(task.id)!) : null, timingIncomplete: ledger.incomplete };
      });
      result.runs = runs.map(run => {
        const rawUsage = { ...(run.result_json ? JSON.parse(run.result_json) as Record<string, unknown> : {}), ...usageEvidence.get(run.id) };
        const parsedUsage = TokenUsageSchema.safeParse(rawUsage["tokenUsage"]); const tokenUsage = parsedUsage.success ? parsedUsage.data : null;
        const costUsd = cost(rawUsage["costUsd"]);
        if (tokenUsage) { result.totals.usageReportedRuns++; result.totals.inputTokens = (result.totals.inputTokens ?? 0) + tokenUsage.input; result.totals.outputTokens = (result.totals.outputTokens ?? 0) + tokenUsage.output; }
        else result.totals.usageMissingRuns++;
        if (costUsd !== null) { result.totals.costReportedRuns++; result.totals.reportedCostUsd = (result.totals.reportedCostUsd ?? 0) + costUsd; } else result.totals.costMissingRuns++;
        if (run.status === "COMPLETED") result.totals.completed++;
        if (run.status === "FAILED") result.totals.failed++;
        if (run.status === "CANCELLED") result.totals.cancelled++;
        if (run.status === "TIMEOUT") result.totals.timedOut++;
        const start = starts.get(run.id);
        return { id: run.id, taskId: run.task_id, role: run.role, status: run.status, queueMs: start !== undefined ? duration(time(run.created_at), start) : null,
          executionMs: start !== undefined ? duration(start, ends.get(run.id) ?? (["CREATED", "STARTING", "RUNNING"].includes(run.status) ? now : Number.NaN)) : null, tokenUsage, costUsd };
      });
      result.integrations = integrations.map(record => {
        const ledger = integrationLedgers.get(record.id)!;
        if (ledger.state !== "terminal") advance(ledger, now, ledger.state);
        return { id: record.id, taskId: record.task_id, status: record.status, stageMs: ledger.milliseconds,
          deliveredMs: integrationDelivery.has(record.id) ? duration(time(record.created_at), integrationDelivery.get(record.id)!) : null };
      });
      return result;
    })();
  }
}
