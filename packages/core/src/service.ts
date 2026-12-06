import crypto from "node:crypto";
import fs from "node:fs";
import {
  IssueQConfigSchema,
  DiagnosticRecordSchema,
  toIssueQError,
  type DiagnosticRecord,
  type IssueQConfig,
  type ConfigStatus,
  CompletionListInputSchema,
  EventReadInputSchema,
  IssueQError,
  QaListInputSchema,
  RunFinalizationSchema,
  RunListInputSchema,
  type RunListInput,
  QAReportSchema,
  type QAReport,
  type RunFinalization,
  type RunFinalizationInput,
  TaskCreateInputSchema,
  TaskDepAddInputSchema,
  TaskDepCheckInputSchema,
  TaskDepListInputSchema,
  TaskDepRemoveInputSchema,
  TaskListInputSchema,
  TaskUpdateInputSchema,
  TaskAutomationInputSchema,
  type TaskAutomationInput,
  type TaskAutomationStatus,
  ExecutionInputSchema,
  TokenUsageSchema,
  PreparedManifestSchema,
  type ExecutionInput,
  TaskRedoInputSchema,
  type TaskRedoInput,
  type AgentRole,
  type AgentRunRecord,
  type AgentRunStatus,
  type ArtifactListInput,
  type ArtifactRecord,
  type ArtifactRegisterInput,
  type ArtifactStatus,
  type CliAdapterTemplate,
  type CompletionBufferEntry,
  type CompletionListInput,
  type CompletionQaStatus,
  type DependencyStage,
  type EventReadInput,
  type EventReadOutput,
  type PreparedManifestInput,
  type QaListInput,
  type QARunRecord,
  type QARunStatus,
  type ReadSetRecord,
  type SnapshotCreateInput,
  type SnapshotRecord,
  type SnapshotReference,
  type TaskCreateInput,
  type TaskDepAddInput,
  type TaskDepListInput,
  type TaskDepRemoveInput,
  type TaskDependencyCheckOutput,
  type TaskDependencyRecord,
  type TaskListInput,
  type TaskPreparationRecord,
  type TaskRecord,
  type TaskStatus,
  type TaskUpdateInput,
  type TaskValidationOutput,
  type QAVerdict,
} from "@issueq/protocol";
import { DependencyChecker, type DependencyCheckerOptions } from "./dag.js";
import { openDatabase, type IssueQDatabase } from "./db.js";
import { EventStore } from "./event-store.js";
import { resolveIssueQPaths, type IssueQPaths } from "./paths.js";
import { SnapshotManager } from "./snapshot.js";
import {
  assertAgentRunTransition,
  assertQARunTransition,
  assertTaskTransition,
  isTerminalAgentRunStatus,
  isTerminalQARunStatus,
} from "./state-machine.js";
import { SnapshotValidator } from "./validator.js";
import { automaticTaskEligible, automationBudgetBlocker, workflowRetryAt } from "./automation.js";
import { captureExecutionInput, loadExecutionInputIndex, type ExecutionInputIndex } from "./execution-input.js";
import { IntegrationStore } from "./integration.js";
import { ArtifactGraphStore } from "./artifact-graph.js";
import { WorkflowMetrics } from "./metrics.js";
import { SpeculationController } from "./speculation.js";
import { hasDatabaseTable } from "./schema-cache.js";

interface TaskRow {
  result_valid?: number;
  result_run_id?: string | null;
  result_invalid_reason?: string | null;
  automation_paused: number;
  repair_attempts: number;
  qa_infra_retries: number;
  next_attempt_at: string | null;
  automation_blocked_reason: string | null;
  current_qa_run_id: string | null;
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: number;
  speculative_allowed: number;
  acceptance_criteria_json: string;
  assigned_worktree: string | null;
  head_commit: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
}

interface AgentRunRow {
  speculative?: number;
  preparation_specification_key?: string | null;
  input_valid?: number;
  input_versions_json?: string | null;
  automatic: number;
  result_json: string | null;
  id: string;
  task_id: string;
  role: AgentRole;
  adapter: string;
  status: AgentRunStatus;
  worktree_path: string | null;
  base_commit: string | null;
  base_snapshot_id: string | null;
  output_commit: string | null;
  pid: number | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  exit_code: number | null;
  log_path: string | null;
  summary: string | null;
  created_at: string;
  updated_at: string;
}

interface QARunRow {
  specification_key?: string | null;
  report_json: string | null;
  attempt: number;
  reported_verdict: QAVerdict | null;
  id: string;
  task_id: string;
  agent_run_id: string | null;
  target_commit: string;
  phase: "task_qa" | "integration_qa";
  status: QARunStatus;
  summary: string | null;
  report_path: string | null;
  created_at: string;
  updated_at: string;
}

interface CompletionBufferRow {
  result_valid?: number;
  id: string;
  task_id: string;
  run_id: string;
  base_commit: string | null;
  output_commit: string;
  qa_status: CompletionQaStatus;
  completed_at: string;
  updated_at: string;
}

function rowToTask(row: TaskRow): TaskRecord {
  return {
    result: { valid: row.result_valid !== 0, runId: row.result_run_id ?? null, reason: row.result_invalid_reason ?? null },
    automation: { paused: row.automation_paused === 1, repairAttempts: row.repair_attempts ?? 0,
      qaInfraRetries: row.qa_infra_retries ?? 0, nextAttemptAt: row.next_attempt_at ?? null, blockedReason: row.automation_blocked_reason ?? null },
    currentQaRunId: row.current_qa_run_id,
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    speculativeAllowed: row.speculative_allowed === 1,
    acceptanceCriteria: JSON.parse(row.acceptance_criteria_json) as string[],
    assignedWorktree: row.assigned_worktree,
    headCommit: row.head_commit,
    retryCount: row.retry_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToAgentRun(row: AgentRunRow): AgentRunRecord {
  return {
    speculative: row.speculative === 1,
    preparationSpecificationKey: row.preparation_specification_key ?? null,
    inputValid: row.input_valid !== 0,
    inputVersions: row.input_versions_json ? ExecutionInputSchema.parse(JSON.parse(row.input_versions_json)) : null,
    automatic: row.automatic === 1,
    error: (row.result_json ? JSON.parse(row.result_json) as { error?: AgentRunRecord["error"] } : {}).error ?? null,
    id: row.id,
    taskId: row.task_id,
    role: row.role,
    adapter: row.adapter,
    status: row.status,
    worktreePath: row.worktree_path,
    baseCommit: row.base_commit,
    baseSnapshotId: row.base_snapshot_id ?? null,
    outputCommit: row.output_commit,
    pid: row.pid,
    leaseExpiresAt: row.lease_expires_at,
    heartbeatAt: row.heartbeat_at,
    exitCode: row.exit_code,
    logPath: row.log_path,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToQARun(row: QARunRow): QARunRecord {
  return {
    specificationKey: row.specification_key ?? null,
    report: row.report_json ? QAReportSchema.parse(JSON.parse(row.report_json)) : null,
    attempt: row.attempt,
    reportedVerdict: row.reported_verdict,
    id: row.id,
    taskId: row.task_id,
    agentRunId: row.agent_run_id,
    targetCommit: row.target_commit,
    phase: row.phase,
    status: row.status,
    summary: row.summary,
    reportPath: row.report_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToCompletionBuffer(row: CompletionBufferRow): CompletionBufferEntry {
  return {
    resultValid: row.result_valid !== 0,
    id: row.id,
    taskId: row.task_id,
    runId: row.run_id,
    baseCommit: row.base_commit,
    outputCommit: row.output_commit,
    qaStatus: row.qa_status,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

export type { IssueQConfig, SchedulerConfig } from "@issueq/protocol";
export const DEFAULT_CONFIG: IssueQConfig = IssueQConfigSchema.parse({});

export class IssueQService {
  readonly paths: IssueQPaths;
  readonly db: IssueQDatabase;
  readonly events: EventStore;
  readonly snapshots: SnapshotManager;
  readonly integrations: IntegrationStore;
  readonly artifactGraph: ArtifactGraphStore;
  readonly metrics: WorkflowMetrics;
  readonly speculation: SpeculationController;

  private constructor(paths: IssueQPaths, db: IssueQDatabase) {
    this.paths = paths;
    this.db = db;
    hasDatabaseTable(db, "tasks"); // Prime stable metadata outside any domain transaction.
    this.events = new EventStore(db);
    this.snapshots = new SnapshotManager(db, this.events);
    this.integrations = new IntegrationStore(this);
    this.artifactGraph = new ArtifactGraphStore(this);
    this.metrics = new WorkflowMetrics(this);
    this.speculation = new SpeculationController(this);
  }

  static initWorkspace(
    repoRoot: string,
    options: { headCommit?: string | null; force?: boolean } = {},
  ): { service: IssueQService; alreadyInitialized: boolean } {
    const paths = resolveIssueQPaths(repoRoot);
    const alreadyInitialized = fs.existsSync(paths.dbPath);

    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.mkdirSync(paths.worktreesDir, { recursive: true });
    fs.mkdirSync(paths.artifactsDir, { recursive: true });
    fs.mkdirSync(paths.logsDir, { recursive: true });

    if (!fs.existsSync(paths.configPath) || options.force) {
      fs.writeFileSync(
        paths.configPath,
        JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n",
        "utf8",
      );
    }

    const db = openDatabase(paths.dbPath);
    const service = new IssueQService(paths, db);

    if (!alreadyInitialized) {
      service.events.append({
        type: "WORKFLOW_INITIALIZED",
        entityType: "workflow",
        entityId: "root",
        payload: {
          repoRoot: paths.repoRoot,
          headCommit: options.headCommit ?? null,
        },
      });
    }

    return { service, alreadyInitialized };
  }

  static open(repoRoot: string, options: { readonly?: boolean } = {}): IssueQService {
    const paths = resolveIssueQPaths(repoRoot);
    if (!fs.existsSync(paths.dbPath)) {
      throw new IssueQError(
        "NOT_INITIALIZED",
        `IssueQ workspace is not initialized at ${paths.repoRoot}. Run "issueq init" first.`,
        { repoRoot: paths.repoRoot },
      );
    }
    const db = openDatabase(paths.dbPath, options);
    return new IssueQService(paths, db);
  }

  close(): void {
    this.db.close();
  }

  /** The daemon freezes non-quota settings at startup. Quotas reload at admission / tick. */
  private runtimeConfig: IssueQConfig | null = null;
  private configCache?: { signature: string; config: IssueQConfig };

  setRuntimeConfig(config: IssueQConfig): void { this.runtimeConfig = structuredClone(config); }

  readConfig(): IssueQConfig {
    let signature = "missing";
    try {
      const stat = fs.statSync(this.paths.configPath);
      signature = `${stat.mtimeMs}:${stat.size}:${stat.ino}:${stat.ctimeMs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new IssueQError("INVALID_INPUT", "config.json: cannot read valid JSON", { path: this.paths.configPath });
    }
    if (this.configCache?.signature === signature) return structuredClone(this.configCache.config);
    let raw: unknown = {};
    try { raw = JSON.parse(fs.readFileSync(this.paths.configPath, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new IssueQError("INVALID_INPUT", "config.json: cannot read valid JSON", { path: this.paths.configPath });
    }
    const parsed = IssueQConfigSchema.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
      throw new IssueQError("INVALID_INPUT", issues.map((issue) => `config.json ${issue.path}: ${issue.message}`).join("; "), { issues });
    }
    this.configCache = { signature, config: structuredClone(parsed.data) };
    return parsed.data;
  }

  private effectiveConfig(configured: IssueQConfig): IssueQConfig {
    return this.runtimeConfig ? { ...this.runtimeConfig, concurrency: configured.concurrency, maxWorktrees: configured.maxWorktrees,
      scheduler: { ...this.runtimeConfig.scheduler, speculativeBudget: configured.scheduler.speculativeBudget } } : configured;
  }

  loadConfig(): IssueQConfig { return structuredClone(this.effectiveConfig(this.readConfig())); }

  getConfigStatus(): ConfigStatus {
    const configured = this.readConfig();
    const effective = structuredClone(this.effectiveConfig(configured));
    return { configured, effective, restartRequired: JSON.stringify(configured) !== JSON.stringify(effective),
      hotReloadFields: ["concurrency", "maxWorktrees", "scheduler.speculativeBudget"] };
  }

  /** Scheduling must never share the bounded presentation list. */
  listSchedulingTasks(statuses: readonly TaskStatus[]): TaskRecord[] {
    if (!statuses.length) return [];
    return (this.db.prepare(`SELECT * FROM tasks WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY rowid`)
      .all(...statuses) as TaskRow[]).map(rowToTask);
  }

  getExecutionInput(taskId: string, rootCommit: string | null): ExecutionInput {
    return captureExecutionInput(this.db, taskId, rootCommit);
  }

  isRunInputCurrent(runId: string): boolean {
    const run = this.getRun(runId);
    if (run.inputValid === false) return false;
    if (!run.inputVersions && !run.preparationSpecificationKey) return this.listTaskDependencies({ taskId: run.taskId, depStage: "action" }).length === 0;
    return this.isIndexedRunInputCurrent(run, loadExecutionInputIndex(this.db));
  }

  private isIndexedRunInputCurrent(run: AgentRunRecord, index: ExecutionInputIndex): boolean {
    if (run.preparationSpecificationKey) {
      const task = index.tasks.get(run.taskId);
      if (!task) return false;
      let key = index.specificationKeys.get(run.taskId);
      if (!key) {
        key = crypto.createHash("sha256").update(JSON.stringify({ title: task.title, description: task.description, acceptanceCriteria: JSON.parse(task.acceptance_criteria_json) })).digest("hex");
        index.specificationKeys.set(run.taskId, key);
      }
      if (run.preparationSpecificationKey !== key) return false;
    }
    if (run.inputValid === false) return false;
    if (!run.inputVersions) return !index.outgoing.get(run.taskId)?.length;
    const current = captureExecutionInput(this.db, run.taskId, run.inputVersions.rootCommit, index);
    return current.inputKey === run.inputVersions.inputKey && current.dependencies.every(dep => dep.resultValid) &&
      (current.artifactVersions ?? []).every(version => index.artifactStatuses.get(version.id) === "VALID");
  }

  assertTaskResultCurrent(taskId: string): void {
    const task = this.getTask(taskId);
    if (task.result?.valid === false || (task.result?.runId ? !this.isRunInputCurrent(task.result.runId) :
      task.headCommit && this.listTaskDependencies({ taskId, depStage: "action" }).length > 0)) {
      throw new IssueQError("DEPENDENCY_UNSATISFIED", "Task result is stale or lacks execution provenance; use task redo", { taskId, reason: task.result?.reason });
    }
  }

  private invalidateTaskResult(taskId: string, reason: string): boolean {
    const task = this.getTask(taskId);
    if (["DONE", "CANCELLED", "SPECULATIVE_DISCARDED"].includes(task.status) || task.result?.valid === false) return false;
    const active = this.db.prepare("SELECT 1 FROM agent_runs WHERE task_id = ? AND role IN ('coding', 'repair') AND status IN ('CREATED', 'STARTING', 'RUNNING') AND input_versions_json IS NOT NULL LIMIT 1").get(taskId);
    if (!task.headCommit && !active) return false;
    this.db.prepare("UPDATE tasks SET result_valid = 0, result_invalid_reason = ? WHERE id = ?").run(reason, taskId);
    this.db.prepare("UPDATE agent_runs SET input_valid = 0 WHERE task_id = ? AND role IN ('coding', 'repair')").run(taskId);
    this.db.prepare("UPDATE completion_buffer SET result_valid = 0, qa_status = 'STALE' WHERE task_id = ?").run(taskId);
    this.db.prepare("UPDATE artifacts SET status = 'INVALID' WHERE task_id = ? AND status != 'DISCARDED'").run(taskId);
    this.markTaskQARunsStale(taskId);
    this.transitionTask(taskId, "BLOCKED", { reason });
    this.events.append({ type: "TASK_RESULT_INVALIDATED", entityType: "task", entityId: taskId, payload: { reason, headCommit: task.headCommit, runId: task.result?.runId ?? null } });
    return true;
  }

  private invalidateDownstreamResults(taskId: string, includeSelf: boolean, reason: string, index?: ExecutionInputIndex): void {
    const reverse = index?.reverse ?? new Map<string, string[]>();
    if (!index) for (const edge of this.listTaskDependencies({ depStage: "action" })) {
      if (!reverse.has(edge.dependsOnTaskId)) reverse.set(edge.dependsOnTaskId, []);
      reverse.get(edge.dependsOnTaskId)!.push(edge.taskId);
    }
    const visited = new Set<string>();
    const pending = includeSelf ? [taskId] : [...(reverse.get(taskId) ?? [])];
    for (let position = 0; position < pending.length; position++) {
      const id = pending[position]!;
      if (visited.has(id)) continue;
      visited.add(id);
      if (this.invalidateTaskResult(id, reason) && index) {
        const task = index.tasks.get(id); if (task) task.result_valid = 0;
        for (const artifact of index.artifacts.get(id) ?? []) index.artifactStatuses.set(artifact.id, "INVALID");
      }
      pending.push(...(reverse.get(id) ?? []));
    }
  }

  /** Graph version replacement uses the same durable result/QA invalidation as commit changes. */
  invalidateArtifactInputs(taskId: string, reason: string): void {
    this.invalidateDownstreamResults(taskId, true, reason);
  }

  reconcileResultValidity(): void {
    this.db.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM tasks").all() as TaskRow[];
      const runs = new Map(this.listActiveRuns().filter(run => run.role === "coding" || run.role === "repair").map(run => [run.id, run]));
      const activeByTask = new Map<string, AgentRunRecord[]>();
      for (const run of runs.values()) {
        const active = activeByTask.get(run.taskId) ?? []; active.push(run); activeByTask.set(run.taskId, active);
      }
      const candidates = rows.filter(row => row.result_valid === 1 && !["DONE", "CANCELLED", "SPECULATIVE_DISCARDED"].includes(row.status) &&
        (row.head_commit || activeByTask.get(row.id)?.some(run => run.inputVersions)));
      if (!candidates.length) return;
      const index = loadExecutionInputIndex(this.db, rows);
      const missing = [...new Set(candidates.flatMap(row => row.result_run_id && !runs.has(row.result_run_id) ? [row.result_run_id] : []))];
      for (let offset = 0; offset < missing.length; offset += 500) {
        const ids = missing.slice(offset, offset + 500);
        for (const row of this.db.prepare(`SELECT * FROM agent_runs WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as AgentRunRow[]) runs.set(row.id, rowToAgentRun(row));
      }
      for (const row of candidates) {
        if (row.result_valid !== 1 || ["DONE", "CANCELLED", "SPECULATIVE_DISCARDED"].includes(row.status)) continue;
        const task = rowToTask(row);
        const active = activeByTask.get(task.id) ?? [];
        const unknown = task.headCommit && !task.result?.runId && !!index.outgoing.get(task.id)?.length;
        const resultRun = task.result?.runId ? runs.get(task.result.runId) : undefined;
        if (unknown || (task.result?.runId && (!resultRun || !this.isIndexedRunInputCurrent(resultRun, index))) || active.some(run => !this.isIndexedRunInputCurrent(run, index))) {
          this.invalidateDownstreamResults(task.id, true, unknown ? "execution_provenance_missing" : "execution_input_changed", index);
        }
      }
    })();
  }

  redoTask(rawInput: TaskRedoInput): TaskRecord {
    const { taskId } = TaskRedoInputSchema.parse(rawInput);
    return this.db.transaction(() => {
      const task = this.getTask(taskId);
      if (["DONE", "CANCELLED", "SPECULATIVE_DISCARDED"].includes(task.status) || task.result?.valid !== false) throw new IssueQError("INVALID_STATE_TRANSITION", "Only a stale unintegrated result can be redone", { taskId });
      if (this.listActiveRuns().some(run => run.taskId === taskId)) throw new IssueQError("INVALID_STATE_TRANSITION", "Stop active workers before task redo", { taskId });
      this.invalidateDownstreamResults(taskId, false, "upstream_result_redone");
      this.markTaskQARunsStale(taskId);
      this.artifactGraph.clear(taskId);
      this.db.prepare("DELETE FROM read_sets WHERE task_id = ? AND (artifact_id IS NULL OR artifact_id IN (SELECT id FROM artifacts WHERE logical_key IS NULL))").run(taskId);
      this.db.prepare("DELETE FROM task_preparations WHERE task_id = ?").run(taskId);
      this.db.prepare("UPDATE artifacts SET status = 'DISCARDED' WHERE task_id = ?").run(taskId);
      this.db.prepare(`UPDATE tasks SET head_commit = NULL, assigned_worktree = NULL, result_valid = 1, result_run_id = NULL, result_invalid_reason = NULL,
        retry_count = 0, repair_attempts = 0, qa_infra_retries = 0, next_attempt_at = NULL, automation_blocked_reason = NULL WHERE id = ?`).run(taskId);
      this.transitionTask(taskId, "READY", { reason: "result_redo_requested" });
      this.events.append({ type: "TASK_RESULT_REDO_REQUESTED", entityType: "task", entityId: taskId, payload: { previousCommit: task.headCommit } });
      return this.getTask(taskId);
    })();
  }

  private taskHeadChanged(taskId: string, resultRunId?: string): void {
    const task = this.getTask(taskId);
    this.markTaskQARunsStale(taskId);
    this.db.prepare("UPDATE tasks SET qa_infra_retries = 0, next_attempt_at = NULL, result_valid = 1, result_invalid_reason = NULL, result_run_id = ? WHERE id = ?").run(resultRunId ?? null, taskId);
    if (this.listActiveRuns().some(run => run.taskId === taskId && ["coding", "repair"].includes(run.role) && run.id !== resultRunId)) this.invalidateTaskResult(taskId, "task_head_changed_while_executing");
    if (task.headCommit && !resultRunId && this.listTaskDependencies({ taskId, depStage: "action" }).length > 0) this.invalidateTaskResult(taskId, "execution_provenance_missing");
    this.invalidateDownstreamResults(taskId, false, "upstream_commit_changed");
  }

  pauseTaskAutomation(taskId: string, reason = "user_cancelled"): TaskRecord {
    return this.db.transaction(() => {
      const task = this.getTask(taskId);
      if (!task.automation?.paused) {
        this.db.prepare("UPDATE tasks SET automation_paused = 1 WHERE id = ?").run(taskId);
        this.events.append({ type: "TASK_AUTOMATION_UPDATED", entityType: "task", entityId: taskId, payload: { paused: true, reason } });
      }
      return this.getTask(taskId);
    })();
  }

  controlTaskAutomation(rawInput: TaskAutomationInput): TaskRecord {
    const { taskId, operation } = TaskAutomationInputSchema.parse(rawInput);
    return this.db.transaction(() => {
      const task = this.getTask(taskId);
      if (["DONE", "CANCELLED", "SPECULATIVE_DISCARDED"].includes(task.status)) throw new IssueQError("INVALID_STATE_TRANSITION", "Terminal tasks cannot restart automation", { taskId });
      if (operation === "pause") return this.pauseTaskAutomation(taskId, "user_paused");
      if (operation === "resume" && task.automation?.blockedReason) throw new IssueQError("INVALID_STATE_TRANSITION", "Reset the exhausted workflow budget before resuming", { taskId });
      if (operation === "reset") {
        if (this.db.prepare("SELECT 1 FROM agent_runs WHERE task_id = ? AND status IN ('CREATED', 'STARTING', 'RUNNING') LIMIT 1").get(taskId)) throw new IssueQError("INVALID_STATE_TRANSITION", "Cannot reset automation while a worker is active", { taskId });
        this.db.prepare("UPDATE tasks SET repair_attempts = 0, qa_infra_retries = 0, retry_count = 0, next_attempt_at = NULL, automation_blocked_reason = NULL WHERE id = ?").run(taskId);
        if (task.status === "BLOCKED" && task.automation?.blockedReason && task.headCommit && task.result?.valid !== false) {
          const qa = task.currentQaRunId ? this.getQARun(task.currentQaRunId) : null;
          const status = qa?.targetCommit === task.headCommit && qa.reportedVerdict === "FAILED" ? "QA_FAILED" : "QA_PENDING";
          this.transitionTask(taskId, status, { reason: "automation_budget_reset" });
        }
      }
      this.db.prepare("UPDATE tasks SET automation_paused = 0 WHERE id = ?").run(taskId);
      this.events.append({ type: "TASK_AUTOMATION_UPDATED", entityType: "task", entityId: taskId, payload: { operation, paused: false } });
      return this.getTask(taskId);
    })();
  }

  private blockTaskAutomation(taskId: string, reason: string): void {
    this.db.prepare("UPDATE tasks SET automation_blocked_reason = ?, next_attempt_at = NULL WHERE id = ?").run(reason, taskId);
    this.transitionTask(taskId, "BLOCKED", { reason });
  }

  reconcileAutomationBudgets(): void {
    this.db.transaction(() => {
      const config = this.loadConfig().workflow;
      for (const task of this.listSchedulingTasks(["QA_PENDING", "QA_FAILED"])) {
        if (task.automation?.paused) continue;
        const blocker = automationBudgetBlocker(task, config);
        if (blocker) this.blockTaskAutomation(task.id, blocker);
      }
    })();
  }

  // --- Tasks ---

  recordDiagnostic(context: { taskId?: string; runId?: string; stage: string }, error: unknown): void {
    const failure = toIssueQError(error);
    const payload = { taskId: context.taskId ?? null, runId: context.runId ?? null, stage: context.stage, code: failure.code, message: failure.message };
    const recent = this.listDiagnostics(1)[0];
    // Repeated scheduler failures stay visible without appending the same event each tick.
    if (recent && Date.now() - Date.parse(recent.createdAt) < 60_000 && Object.entries(payload).every(([key, value]) => recent[key as keyof DiagnosticRecord] === value)) return;
    this.db.transaction(() => this.events.append({ type: "RUNTIME_DIAGNOSTIC", entityType: "runtime", entityId: context.runId ?? context.taskId ?? "supervisor", payload }))();
  }

  listDiagnostics(limit = 20): DiagnosticRecord[] {
    const rows = this.db.prepare("SELECT seq, created_at, payload_json FROM events WHERE type = 'RUNTIME_DIAGNOSTIC' ORDER BY seq DESC LIMIT ?")
      .all(limit) as Array<{ seq: number; created_at: string; payload_json: string }>;
    return rows.map(row => DiagnosticRecordSchema.parse({ ...JSON.parse(row.payload_json) as Record<string, unknown>, seq: row.seq, createdAt: row.created_at }));
  }

  getDependencyBlockers(options: DependencyCheckerOptions = {}): TaskDependencyCheckOutput[] {
    const checker = this.getDependencyChecker(options).prepareBatch();
    return this.listSchedulingTasks(["BACKLOG", "READY", "REPREPARING", "PREPARED", "WAITING_DEPENDENCY", "ACTION_READY"])
      .map(task => checker.checkTask(task.id, task.status === "BACKLOG" || task.status === "REPREPARING" ? "prep" : "action"))
      .filter(check => !check.satisfied).slice(0, 50);
  }

  /** Unbounded inventory for maintenance; presentation limits must not hide references. */
  getMaintenanceInventory() {
    const runs = (this.db.prepare("SELECT * FROM agent_runs").all() as AgentRunRow[]).map(rowToAgentRun);
    const artifacts = this.db.prepare("SELECT content_path AS contentPath FROM artifacts WHERE status != 'DISCARDED'").all() as Array<{ contentPath: string }>;
    const snapshots = this.db.prepare("SELECT id, git_commit AS gitCommit, gc_eligible AS gcEligible, created_at AS createdAt FROM snapshots").all() as Array<{ id: string; gitCommit: string; gcEligible: number; createdAt: string }>;
    const protectedSnapshots = new Set((this.db.prepare(`SELECT id FROM snapshots WHERE ref_count > 0 OR gc_eligible = 0
      UNION SELECT base_snapshot_id FROM task_preparations UNION SELECT validated_snapshot_id FROM task_preparations
      UNION SELECT snapshot_id FROM read_sets UNION SELECT snapshot_id FROM artifacts WHERE status != 'DISCARDED'
      UNION SELECT snapshot_id FROM snapshot_pins WHERE released_at IS NULL`).all() as Array<{ id: string | null }>).map(row => row.id));
    if (hasDatabaseTable(this.db, "artifact_heads")) {
      for (const row of this.db.prepare(`SELECT validated_snapshot_id AS id FROM artifacts WHERE status != 'DISCARDED'
        UNION SELECT json_extract(reprepare_json, '$.targetSnapshotId') FROM task_preparations`).all() as Array<{ id: string | null }>) protectedSnapshots.add(row.id);
    }
    const protectedCommits = new Set((this.db.prepare(`SELECT head_commit AS value FROM tasks WHERE head_commit IS NOT NULL
      UNION SELECT output_commit FROM completion_buffer`).all() as Array<{ value: string }>).map(row => row.value));
    const pinnedRuns = new Set((this.db.prepare("SELECT run_id FROM snapshot_pins WHERE released_at IS NULL").all() as Array<{ run_id: string }>).map(row => row.run_id));
    return { runs, artifacts, snapshots, protectedSnapshots, protectedCommits, pinnedRuns };
  }

  createTask(rawInput: TaskCreateInput): TaskRecord {
    const input = TaskCreateInputSchema.parse(rawInput);
    const id = input.id ?? makeId("TASK");
    const now = new Date().toISOString();

    const tx = this.db.transaction(() => {
      const exists = this.db
        .prepare("SELECT id FROM tasks WHERE id = ?")
        .get(id) as { id: string } | undefined;
      if (exists) {
        throw new IssueQError("ALREADY_EXISTS", `Task already exists: ${id}`, {
          taskId: id,
        });
      }

      this.db
        .prepare(
          `INSERT INTO tasks (
             id, title, description, status, priority, speculative_allowed,
             acceptance_criteria_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.title,
          input.description,
          input.initialStatus,
          input.priority,
          input.speculativeAllowed ? 1 : 0,
          JSON.stringify(input.acceptanceCriteria),
          now,
          now,
        );

      this.events.append({
        type: "TASK_CREATED",
        entityType: "task",
        entityId: id,
        payload: {
          title: input.title,
          status: input.initialStatus,
          priority: input.priority,
        },
      });

      return this.getTask(id);
    });

    return tx();
  }

  getTask(taskId: string): TaskRecord {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(taskId) as TaskRow | undefined;
    if (!row) {
      throw new IssueQError("NOT_FOUND", `Task not found: ${taskId}`, {
        taskId,
      });
    }
    return rowToTask(row);
  }

  listTasks(rawInput: Partial<TaskListInput> = {}): TaskRecord[] {
    const input = TaskListInputSchema.parse(rawInput);
    if (input.status) {
      const rows = this.db
        .prepare(
          `SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, created_at ASC LIMIT ?`,
        )
        .all(input.status, input.limit) as TaskRow[];
      return rows.map(rowToTask);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks ORDER BY priority DESC, created_at ASC LIMIT ?`,
      )
      .all(input.limit) as TaskRow[];
    return rows.map(rowToTask);
  }

  updateTask(rawInput: TaskUpdateInput): TaskRecord {
    const input = TaskUpdateInputSchema.parse(rawInput);

    const tx = this.db.transaction(() => {
      const current = this.getTask(input.taskId);
      if (input.headCommit !== undefined && input.headCommit !== current.headCommit && (["DONE", "CANCELLED", "SPECULATIVE_DISCARDED"].includes(current.status) || current.result?.valid === false)) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Cannot replace a terminal or stale result; use task redo", { taskId: current.id });
      if (input.status && ["QA_PENDING", "QA_PASSED", "QA_FAILED", "REPAIRING", "INTEGRATING", "DONE"].includes(input.status)) this.assertTaskResultCurrent(current.id);
      const nextStatus = input.status ?? current.status;
      if (input.status && input.status !== current.status) {
        assertTaskTransition(current.status, input.status);
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE tasks
           SET title = ?,
               description = ?,
               priority = ?,
               status = ?,
               speculative_allowed = ?,
               acceptance_criteria_json = ?,
               head_commit = ?,
               assigned_worktree = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.title ?? current.title,
          input.description ?? current.description,
          input.priority ?? current.priority,
          nextStatus,
          (input.speculativeAllowed ?? current.speculativeAllowed) ? 1 : 0,
          JSON.stringify(input.acceptanceCriteria ?? current.acceptanceCriteria),
          input.headCommit !== undefined ? input.headCommit : current.headCommit,
          input.assignedWorktree !== undefined
            ? input.assignedWorktree
            : current.assignedWorktree,
          now,
          current.id,
        );

      if (input.headCommit !== undefined && input.headCommit !== current.headCommit) this.taskHeadChanged(current.id);

      if (nextStatus !== current.status) {
        this.events.append({
          type: "TASK_STATE_CHANGED",
          entityType: "task",
          entityId: current.id,
          payload: { from: current.status, to: nextStatus },
        });
      } else {
        this.events.append({
          type: "TASK_UPDATED",
          entityType: "task",
          entityId: current.id,
          payload: { fields: Object.keys(input).filter((k) => k !== "taskId") },
        });
      }

      return this.getTask(current.id);
    });

    return tx();
  }

  transitionTask(
    taskId: string,
    to: TaskStatus,
    options: {
      headCommit?: string | null;
      assignedWorktree?: string | null;
      incrementRetry?: boolean;
      reason?: string;
      extraPayload?: Record<string, unknown>;
      resultRunId?: string;
    } = {},
  ): TaskRecord {
    const tx = this.db.transaction(() => {
      const current = this.getTask(taskId);
      if (options.headCommit !== undefined && options.headCommit !== current.headCommit && ["DONE", "CANCELLED", "SPECULATIVE_DISCARDED"].includes(current.status)) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Terminal result commits are immutable", { taskId });
      if (options.resultRunId) {
        const source = this.getRun(options.resultRunId);
        if (source.taskId !== taskId || source.status !== "COMPLETED" || source.outputCommit !== options.headCommit || !this.isRunInputCurrent(source.id)) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Result publication requires the current completed execution", { taskId });
      }
      if (["QA_PENDING", "QA_PASSED", "QA_FAILED", "REPAIRING", "INTEGRATING", "DONE"].includes(to) && !options.resultRunId) this.assertTaskResultCurrent(taskId);
      assertTaskTransition(current.status, to);

      const now = new Date().toISOString();
      const nextRetry = options.incrementRetry
        ? current.retryCount + 1
        : current.retryCount;

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?,
               head_commit = ?,
               assigned_worktree = ?,
               retry_count = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          to,
          options.headCommit !== undefined ? options.headCommit : current.headCommit,
          options.assignedWorktree !== undefined
            ? options.assignedWorktree
            : current.assignedWorktree,
          nextRetry,
          now,
          current.id,
        );

      if (options.headCommit !== undefined && options.headCommit !== current.headCommit) this.taskHeadChanged(taskId, options.resultRunId);

      if (to !== current.status || options.incrementRetry || options.reason) {
        this.events.append({
          type: "TASK_STATE_CHANGED",
          entityType: "task",
          entityId: current.id,
          payload: {
            from: current.status,
            to,
            ...(options.reason ? { reason: options.reason } : {}),
            ...(options.incrementRetry ? { retryCount: nextRetry } : {}),
            ...(options.headCommit ? { headCommit: options.headCommit } : {}),
            ...(options.extraPayload ?? {}),
          },
        });
      }

      return this.getTask(current.id);
    });

    return tx();
  }

  // --- Task Dependencies (DAG) ---

  getDependencyChecker(
    options: DependencyCheckerOptions = {},
  ): DependencyChecker {
    return new DependencyChecker(this.db, options);
  }

  addTaskDependency(rawInput: TaskDepAddInput): TaskDependencyRecord {
    const input = TaskDepAddInputSchema.parse(rawInput);

    const tx = this.db.transaction(() => {
      // Ensure both tasks exist
      this.getTask(input.taskId);
      this.getTask(input.dependsOnTaskId);

      const checker = this.getDependencyChecker();
      if (checker.detectCycle(input.taskId, input.dependsOnTaskId)) {
        throw new IssueQError(
          "CYCLIC_DEPENDENCY",
          `Adding dependency ${input.taskId} -> ${input.dependsOnTaskId} would create a cycle`,
          {
            taskId: input.taskId,
            dependsOnTaskId: input.dependsOnTaskId,
            depStage: input.depStage,
          },
        );
      }

      const existing = this.db
        .prepare(
          `SELECT task_id FROM task_dependencies
           WHERE task_id = ? AND depends_on_task_id = ? AND dep_stage = ?`,
        )
        .get(input.taskId, input.dependsOnTaskId, input.depStage) as
        | { task_id: string }
        | undefined;
      if (existing) {
        throw new IssueQError(
          "ALREADY_EXISTS",
          `Dependency already exists: ${input.taskId} -> ${input.dependsOnTaskId} (${input.depStage})`,
          {
            taskId: input.taskId,
            dependsOnTaskId: input.dependsOnTaskId,
            depStage: input.depStage,
          },
        );
      }

      const now = new Date().toISOString();
      const artifactType = input.requiredArtifactType ?? null;
      this.db
        .prepare(
          `INSERT INTO task_dependencies (
             task_id, depends_on_task_id, dep_stage, required_artifact_type, created_at
           ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          input.taskId,
          input.dependsOnTaskId,
          input.depStage,
          artifactType,
          now,
        );

      this.events.append({
        type: "TASK_DEPENDENCY_ADDED",
        entityType: "task",
        entityId: input.taskId,
        payload: {
          taskId: input.taskId,
          dependsOnTaskId: input.dependsOnTaskId,
          depStage: input.depStage,
          ...(artifactType ? { requiredArtifactType: artifactType } : {}),
        },
      });

      if (input.depStage === "action") this.invalidateDownstreamResults(input.taskId, true, "dependency_edges_changed");

      return {
        taskId: input.taskId,
        dependsOnTaskId: input.dependsOnTaskId,
        depStage: input.depStage,
        requiredArtifactType: artifactType,
        createdAt: now,
      };
    });

    return tx();
  }

  removeTaskDependency(rawInput: TaskDepRemoveInput): {
    taskId: string;
    dependsOnTaskId: string;
    depStage: DependencyStage | null;
    removed: number;
  } {
    const input = TaskDepRemoveInputSchema.parse(rawInput);

    const tx = this.db.transaction(() => {
      this.getTask(input.taskId);

      const affectsAction = (!input.depStage || input.depStage === "action") && this.listTaskDependencies({ taskId: input.taskId, depStage: "action" }).some(edge => edge.dependsOnTaskId === input.dependsOnTaskId);

      const result = input.depStage
        ? this.db
            .prepare(
              `DELETE FROM task_dependencies
               WHERE task_id = ? AND depends_on_task_id = ? AND dep_stage = ?`,
            )
            .run(input.taskId, input.dependsOnTaskId, input.depStage)
        : this.db
            .prepare(
              `DELETE FROM task_dependencies
               WHERE task_id = ? AND depends_on_task_id = ?`,
            )
            .run(input.taskId, input.dependsOnTaskId);

      if (result.changes > 0) {
        if (affectsAction) this.invalidateDownstreamResults(input.taskId, true, "dependency_edges_changed");
        this.events.append({
          type: "TASK_DEPENDENCY_REMOVED",
          entityType: "task",
          entityId: input.taskId,
          payload: {
            taskId: input.taskId,
            dependsOnTaskId: input.dependsOnTaskId,
            ...(input.depStage ? { depStage: input.depStage } : {}),
            removed: result.changes,
          },
        });
      }

      return {
        taskId: input.taskId,
        dependsOnTaskId: input.dependsOnTaskId,
        depStage: input.depStage ?? null,
        removed: result.changes,
      };
    });

    return tx();
  }

  listTaskDependencies(
    rawInput: TaskDepListInput = {},
  ): TaskDependencyRecord[] {
    const input = TaskDepListInputSchema.parse(rawInput);
    if (input.taskId) {
      this.getTask(input.taskId);
    }
    return this.getDependencyChecker().listTaskDependencies(
      input.taskId,
      input.depStage,
    );
  }

  checkTaskDependencies(
    taskId: string,
    stage: DependencyStage = "action",
    options: DependencyCheckerOptions = {},
  ): TaskDependencyCheckOutput {
    const input = TaskDepCheckInputSchema.parse({ taskId, depStage: stage });
    this.getTask(input.taskId);
    return this.getDependencyChecker(options).checkTask(
      input.taskId,
      input.depStage,
    );
  }

  // --- Agent Runs ---

  createRunRecord(params: {
    taskId: string;
    role: AgentRole;
    adapter: string;
    worktreePath?: string | null;
    baseCommit?: string | null;
    baseSnapshotId?: string | null;
    logPath?: string | null;
    admissionKey?: string;
    requestKey?: string;
    requestHash?: string;
    allowedTaskStatuses?: readonly TaskStatus[];
    automatic?: boolean;
    speculative?: boolean;
  }): AgentRunRecord {
    const tx = this.db.transaction(() => {
      const task = this.getTask(params.taskId);
      if (["coding", "repair"].includes(params.role)) this.assertTaskResultCurrent(task.id);
      if (params.automatic && (params.role !== (task.status === "QA_PENDING" ? "qa" : task.status === "QA_FAILED" ? "repair" : null)
        || !automaticTaskEligible(task, this.loadConfig().workflow, Date.now()))) {
        throw new IssueQError("INVALID_STATE_TRANSITION", "Automatic task is paused, delayed or has exhausted its budget", { taskId: task.id });
      }
      if (params.allowedTaskStatuses && !params.allowedTaskStatuses.includes(task.status)) {
        throw new IssueQError("INVALID_STATE_TRANSITION", `Cannot claim ${params.role} worker for task in ${task.status}`, { taskId: task.id, status: task.status });
      }
      const admissionKey = params.admissionKey ?? JSON.stringify([params.taskId,
        ["coding", "prep", "repair"].includes(params.role) ? "work" : params.role,
        ...(params.role === "qa" ? [params.baseCommit ?? "HEAD"] : []),
      ]);
      if (this.db.prepare("SELECT id FROM agent_runs WHERE admission_key = ? AND status IN ('CREATED', 'STARTING', 'RUNNING')").get(admissionKey)) {
        throw new IssueQError("INVALID_STATE_TRANSITION", "Task already has an active worker for this stage", { taskId: params.taskId, role: params.role });
      }
      const id = makeId("RUN");
      const now = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO agent_runs (
             id, task_id, role, adapter, status, worktree_path, base_commit, base_snapshot_id,
             log_path, created_at, updated_at, admission_key, request_key, request_hash, automatic
           ) VALUES (?, ?, ?, ?, 'CREATED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.taskId,
          params.role,
          params.adapter,
          params.worktreePath ?? null,
          params.baseCommit ?? null,
          params.baseSnapshotId ?? null,
          params.logPath ?? null,
          now,
          now,
          admissionKey,
          params.requestKey ?? null,
          params.requestHash ?? null,
          params.automatic ? 1 : 0,
        );
      if (params.automatic && params.role === "repair") {
        this.db.prepare("UPDATE tasks SET repair_attempts = repair_attempts + 1, next_attempt_at = NULL WHERE id = ?").run(task.id);
        this.events.append({ type: "TASK_AUTOMATION_UPDATED", entityType: "task", entityId: task.id,
          payload: { repairAttempts: (task.automation?.repairAttempts ?? 0) + 1, reason: "repair_claimed" } });
      }

      const preparationKey = params.role === "prep" ? this.getTaskSpecificationKey(task.id) : params.role === "coding" ? this.getTaskPreparation(task.id)?.specificationKey ?? null : null;
      this.db.prepare("UPDATE agent_runs SET speculative = ?, preparation_specification_key = ? WHERE id = ?").run(params.speculative ? 1 : 0, preparationKey, id);

      this.events.append({
        type: "RUN_CREATED",
        entityType: "agent_run",
        entityId: id,
        payload: {
          taskId: params.taskId,
          role: params.role,
          adapter: params.adapter,
          automatic: params.automatic ?? false,
          speculative: params.speculative ?? false,
          ...(params.baseSnapshotId ? { baseSnapshotId: params.baseSnapshotId } : {}),
        },
      });

      return this.getRun(id);
    });

    return tx();
  }

  getRun(runId: string): AgentRunRecord {
    const row = this.db
      .prepare("SELECT * FROM agent_runs WHERE id = ?")
      .get(runId) as AgentRunRow | undefined;
    if (!row) {
      throw new IssueQError("NOT_FOUND", `Agent run not found: ${runId}`, {
        runId,
      });
    }
    return rowToAgentRun(row);
  }

  listActiveRuns(): AgentRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_runs WHERE status IN ('CREATED', 'STARTING', 'RUNNING') ORDER BY created_at ASC`,
      )
      .all() as AgentRunRow[];
    return rows.map(rowToAgentRun);
  }

  listRuns(rawInput: RunListInput = {}): AgentRunRecord[] {
    const input = RunListInputSchema.parse(rawInput);
    const clauses: string[] = []; const args: Array<string | number> = [];
    for (const [column, value] of [["task_id", input.taskId], ["role", input.role], ["status", input.status]] as const) {
      if (value) { clauses.push(`${column} = ?`); args.push(value); }
    }
    return (this.db.prepare(`SELECT * FROM agent_runs ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY rowid DESC LIMIT ?`)
      .all(...args, input.limit) as AgentRunRow[]).map(rowToAgentRun);
  }

  getRunByRequestKey(key: string): { run: AgentRunRecord; requestHash: string | null } | null {
    const row = this.db.prepare("SELECT * FROM agent_runs WHERE request_key = ?").get(key) as (AgentRunRow & { request_hash: string | null }) | undefined;
    return row ? { run: rowToAgentRun(row), requestHash: row.request_hash } : null;
  }

  bindRunInput(runId: string, baseCommit: string | null, baseSnapshotId?: string): AgentRunRecord {
    return this.db.transaction(() => {
      const run = this.getRun(runId);
      if (run.status !== "CREATED") throw new IssueQError("INVALID_STATE_TRANSITION", "Only a claimed run may bind its input", { runId });
      if (run.role === "qa" && this.db.prepare(`SELECT id FROM agent_runs WHERE id != ? AND task_id = ? AND role = 'qa'
        AND base_commit = ? AND status IN ('CREATED', 'STARTING', 'RUNNING')`).get(run.id, run.taskId, baseCommit)) {
        throw new IssueQError("INVALID_STATE_TRANSITION", "QA is already running for this target commit", { runId, baseCommit });
      }
      let inputVersions: ExecutionInput | null = null;
      if (run.role === "coding" || run.role === "repair") {
        this.assertTaskResultCurrent(run.taskId);
        const task = this.getTask(run.taskId);
        const snapshot = baseSnapshotId ? this.getSnapshot(baseSnapshotId) : null;
        const rootCommit = typeof snapshot?.manifest.metadata?.["rootCommit"] === "string" ? snapshot.manifest.metadata["rootCommit"] : baseCommit;
        inputVersions = run.role === "repair" && task.result?.runId ? this.getRun(task.result.runId).inputVersions ?? this.getExecutionInput(run.taskId, rootCommit) : this.getExecutionInput(run.taskId, rootCommit);
        if (snapshot?.kind === "dependency_input" && snapshot.manifest.metadata?.["inputKey"] !== inputVersions.inputKey) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Input graph or commits changed before binding", { runId });
      }
      this.db.prepare("UPDATE agent_runs SET base_commit = ?, base_snapshot_id = ?, input_versions_json = ? WHERE id = ?").run(baseCommit, baseSnapshotId ?? null, inputVersions ? JSON.stringify(inputVersions) : null, runId);
      this.events.append({ type: "RUN_INPUT_BOUND", entityType: "agent_run", entityId: runId, payload: { baseCommit, baseSnapshotId: baseSnapshotId ?? null } });
      return this.getRun(runId);
    })();
  }

  transitionRun(
    runId: string,
    to: AgentRunStatus,
    patch: {
      pid?: number | null;
      exitCode?: number | null;
      outputCommit?: string | null;
      summary?: string | null;
      worktreePath?: string | null;
      logPath?: string | null;
      leaseExpiresAt?: string | null;
      resultJson?: Record<string, unknown> | null;
    } = {},
  ): AgentRunRecord {
    const tx = this.db.transaction(() => {
      const current = this.getRun(runId);
      assertAgentRunTransition(current.status, to);
      const now = new Date().toISOString();
      const nextLeaseExpiresAt = isTerminalAgentRunStatus(to)
        ? null
        : patch.leaseExpiresAt !== undefined
          ? patch.leaseExpiresAt
          : current.leaseExpiresAt;

      this.db
        .prepare(
          `UPDATE agent_runs
           SET status = ?,
               pid = ?,
               exit_code = ?,
               output_commit = ?,
               summary = ?,
               worktree_path = ?,
               log_path = ?,
               lease_expires_at = ?,
               heartbeat_at = ?,
               result_json = COALESCE(?, result_json),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          to,
          patch.pid !== undefined ? patch.pid : current.pid,
          patch.exitCode !== undefined ? patch.exitCode : current.exitCode,
          patch.outputCommit !== undefined
            ? patch.outputCommit
            : current.outputCommit,
          patch.summary !== undefined ? patch.summary : current.summary,
          patch.worktreePath !== undefined
            ? patch.worktreePath
            : current.worktreePath,
          patch.logPath !== undefined ? patch.logPath : current.logPath,
          nextLeaseExpiresAt,
          now,
          patch.resultJson !== undefined
            ? patch.resultJson === null
              ? null
              : JSON.stringify(patch.resultJson)
            : null,
          now,
          runId,
        );

      const eventTypeMap: Partial<
        Record<
          AgentRunStatus,
          "RUN_STARTED" | "RUN_COMPLETED" | "RUN_FAILED" | "RUN_CANCELLED" | "RUN_TIMEOUT"
        >
      > = {
        RUNNING: "RUN_STARTED",
        COMPLETED: "RUN_COMPLETED",
        FAILED: "RUN_FAILED",
        CANCELLED: "RUN_CANCELLED",
        TIMEOUT: "RUN_TIMEOUT",
      };
      const eventType = eventTypeMap[to];
      if (eventType) {
        this.events.append({
          type: eventType,
          entityType: "agent_run",
          entityId: runId,
          payload: {
            taskId: current.taskId,
            role: current.role,
            from: current.status,
            to,
            ...(patch.exitCode !== undefined ? { exitCode: patch.exitCode } : {}),
            ...(patch.outputCommit ? { outputCommit: patch.outputCommit } : {}),
            ...(patch.summary ? { summary: patch.summary } : {}),
          },
        });
      }

      return this.getRun(runId);
    });

    return tx();
  }

  heartbeatRun(runId: string, leaseMs: number): AgentRunRecord {
    const tx = this.db.transaction(() => {
      const current = this.getRun(runId);
      if (current.status !== "STARTING" && current.status !== "RUNNING") {
        return current;
      }
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const leaseExpiresAt = new Date(nowMs + leaseMs).toISOString();
      this.db
        .prepare(
          `UPDATE agent_runs
           SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(now, leaseExpiresAt, now, runId);
      return this.getRun(runId);
    });
    return tx();
  }

  listExpiredLeaseRuns(nowIso: string = new Date().toISOString()): AgentRunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM agent_runs
         WHERE status IN ('STARTING', 'RUNNING')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= ?
         ORDER BY created_at ASC`,
      )
      .all(nowIso) as AgentRunRow[];
    return rows.map(rowToAgentRun);
  }

  // --- QA Runs ---

  getTaskSpecificationKey(taskId: string): string {
    const { title, description, acceptanceCriteria } = this.getTask(taskId);
    return crypto.createHash("sha256").update(JSON.stringify({ title, description, acceptanceCriteria })).digest("hex");
  }

  createQARun(params: {
    taskId: string;
    targetCommit: string;
    agentRunId?: string | null;
    phase?: "task_qa" | "integration_qa";
  }): QARunRecord {
    const tx = this.db.transaction(() => {
      const task = this.getTask(params.taskId);
      if ((params.phase ?? "task_qa") === "task_qa" && params.targetCommit === task.headCommit) this.assertTaskResultCurrent(task.id);
      const id = makeId("QA");
      const now = new Date().toISOString();
      const phase = params.phase ?? "task_qa";
      const attempt = (this.db.prepare("SELECT COALESCE(MAX(attempt), 0) + 1 AS next FROM qa_runs WHERE task_id = ?").get(task.id) as { next: number }).next;

      this.db
        .prepare(
          `INSERT INTO qa_runs (
             id, task_id, agent_run_id, target_commit, phase, status, created_at, updated_at, attempt, specification_key
           ) VALUES (?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.taskId,
          params.agentRunId ?? null,
          params.targetCommit,
          phase,
          now,
          now,
          attempt,
          phase === "task_qa" ? this.getTaskSpecificationKey(task.id) : null,
        );

      if (phase === "task_qa" && task.status === "QA_PENDING" && task.headCommit === params.targetCommit) {
        this.db.prepare("UPDATE tasks SET current_qa_run_id = ? WHERE id = ?").run(id, task.id);
        this.updateCompletionQaStatus(task.id, "QUEUED", params.targetCommit);
      }

      this.events.append({
        type: "QA_SCHEDULED",
        entityType: "qa_run",
        entityId: id,
        payload: {
          taskId: params.taskId,
          targetCommit: params.targetCommit,
          phase,
          attempt,
        },
      });

      return this.getQARun(id);
    });

    return tx();
  }

  getQARun(qaRunId: string): QARunRecord {
    const row = this.db
      .prepare("SELECT * FROM qa_runs WHERE id = ?")
      .get(qaRunId) as QARunRow | undefined;
    if (!row) {
      throw new IssueQError("NOT_FOUND", `QA run not found: ${qaRunId}`, {
        qaRunId,
      });
    }
    return rowToQARun(row);
  }

  getQARunByAgentRunId(agentRunId: string): QARunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM qa_runs WHERE agent_run_id = ?")
      .get(agentRunId) as QARunRow | undefined;
    return row ? rowToQARun(row) : null;
  }

  listActiveQARuns(): QARunRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM qa_runs WHERE status IN ('QUEUED', 'RUNNING') ORDER BY created_at ASC`,
      )
      .all() as QARunRow[];
    return rows.map(rowToQARun);
  }

  listQARuns(rawInput: Partial<QaListInput> = {}): QARunRecord[] {
    const input = QaListInputSchema.parse(rawInput);
    if (input.taskId) {
      const rows = this.db
        .prepare(
          `SELECT * FROM qa_runs WHERE task_id = ? ORDER BY created_at DESC LIMIT ?`,
        )
        .all(input.taskId, input.limit) as QARunRow[];
      return rows.map(rowToQARun);
    }
    const rows = this.db
      .prepare(`SELECT * FROM qa_runs ORDER BY created_at DESC LIMIT ?`)
      .all(input.limit) as QARunRow[];
    return rows.map(rowToQARun);
  }

  markTaskQARunsStale(taskId: string, excludeQaRunId?: string): QARunRecord[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare("SELECT * FROM qa_runs WHERE task_id = ? AND status != 'STALE' ORDER BY rowid").all(taskId) as QARunRow[];
      const updated: QARunRecord[] = [];
      const excluded = excludeQaRunId ? this.getQARun(excludeQaRunId) : null;
      for (const row of rows) {
        if (row.id === excludeQaRunId) continue;
        updated.push(this.transitionQARun(row.id, "STALE", { summary: "Superseded by newer task commit or attempt" }));
        if (row.target_commit !== excluded?.targetCommit) this.updateCompletionQaStatus(taskId, "STALE", row.target_commit);
      }
      this.db.prepare("UPDATE tasks SET current_qa_run_id = ? WHERE id = ?").run(excludeQaRunId ?? null, taskId);
      return updated;
    })();
  }

  transitionQARun(
    qaRunId: string,
    to: QARunStatus,
    patch: { summary?: string | null; reportPath?: string | null } = {},
  ): QARunRecord {
    const tx = this.db.transaction(() => {
      const current = this.getQARun(qaRunId);
      assertQARunTransition(current.status, to);
      const now = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE qa_runs
           SET status = ?, summary = ?, report_path = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          to,
          patch.summary !== undefined ? patch.summary : current.summary,
          patch.reportPath !== undefined
            ? patch.reportPath
            : current.reportPath,
          now,
          qaRunId,
        );

      const eventMap: Partial<
        Record<
          QARunStatus,
          "QA_STARTED" | "QA_PASSED" | "QA_FAILED" | "QA_INCONCLUSIVE" | "QA_STALE"
        >
      > = {
        RUNNING: "QA_STARTED",
        PASSED: "QA_PASSED",
        FAILED: "QA_FAILED",
        INCONCLUSIVE: "QA_INCONCLUSIVE",
        STALE: "QA_STALE",
      };
      const eventType = eventMap[to];
      if (eventType) {
        this.events.append({
          type: eventType,
          entityType: "qa_run",
          entityId: qaRunId,
          payload: {
            taskId: current.taskId,
            targetCommit: current.targetCommit,
            ...(patch.summary ? { summary: patch.summary } : {}),
            ...(patch.reportPath ? { reportPath: patch.reportPath } : {}),
          },
        });
      }

      return this.getQARun(qaRunId);
    });

    return tx();
  }

  completeQARun(qaRunId: string, result: { verdict: QAVerdict; summary: string; reportPath?: string | null; report?: QAReport }): QARunRecord {
    return this.db.transaction(() => {
      const qa = this.getQARun(qaRunId);
      const task = this.getTask(qa.taskId);
      const current = qa.phase === "task_qa" && task.headCommit === qa.targetCommit && task.currentQaRunId === qa.id && task.result?.valid !== false;
      const stale = qa.status === "STALE" || (qa.phase === "task_qa" && ((task.headCommit !== null && !current) ||
        (qa.specificationKey && qa.specificationKey !== this.getTaskSpecificationKey(task.id))));
      if (qa.reportedVerdict) {
        // A legacy terminal QA can predate its Task / Completion projection. Replay the
        // stored verdict, never the incoming callback, and never a superseded attempt.
        if (current && !stale && qa.status === qa.reportedVerdict) {
          this.updateCompletionQaStatus(task.id, qa.reportedVerdict, qa.targetCommit);
          if (task.status === "QA_PENDING" && qa.reportedVerdict !== "INCONCLUSIVE") {
            this.transitionTask(task.id, qa.reportedVerdict === "PASSED" ? "QA_PASSED" : "QA_FAILED",
              { reason: "qa_projection_recovered", extraPayload: { qaRunId, attempt: qa.attempt } });
          }
        }
        return qa;
      }
      this.db.prepare("UPDATE qa_runs SET reported_verdict = ?, report_json = ? WHERE id = ?").run(result.verdict, result.report ? JSON.stringify(QAReportSchema.parse(result.report)) : null, qa.id);
      const updated = this.transitionQARun(qa.id, stale ? "STALE" : result.verdict, { summary: result.summary, reportPath: result.reportPath });
      if (current && !stale) {
        this.updateCompletionQaStatus(task.id, result.verdict, qa.targetCommit);
        if (task.status === "QA_PENDING" && result.verdict !== "INCONCLUSIVE") this.transitionTask(task.id,
          result.verdict === "PASSED" ? "QA_PASSED" : "QA_FAILED", { reason: "qa_result", extraPayload: { qaRunId, attempt: qa.attempt } });
        const config = this.loadConfig().workflow;
        const run = qa.agentRunId ? this.getRun(qa.agentRunId) : null;
        if (result.verdict === "INCONCLUSIVE" && config.autoQa && run?.automatic && run.status !== "CANCELLED") {
          const failures = (task.automation?.qaInfraRetries ?? 0) + 1;
          this.db.prepare("UPDATE tasks SET qa_infra_retries = ?, next_attempt_at = ? WHERE id = ?")
            .run(failures, workflowRetryAt(config, failures), task.id);
        } else if (result.verdict !== "INCONCLUSIVE") {
          this.db.prepare("UPDATE tasks SET qa_infra_retries = 0, next_attempt_at = ? WHERE id = ?")
            .run(result.verdict === "FAILED" ? workflowRetryAt(config, (task.automation?.repairAttempts ?? 0) + 1) : null, task.id);
        }
        const updatedTask = this.getTask(task.id);
        const blocker = automationBudgetBlocker(updatedTask, config);
        if (blocker && !updatedTask.automation?.paused) this.blockTaskAutomation(task.id, blocker);
      } else if (qa.phase === "task_qa" && task.headCommit !== null &&
        (qa.targetCommit !== task.headCommit || task.currentQaRunId === qa.id)) this.updateCompletionQaStatus(task.id, "STALE", qa.targetCommit);
      this.events.append({ type: "QA_RESULT_RECORDED", entityType: "qa_run", entityId: qa.id,
        payload: { targetCommit: qa.targetCommit, attempt: qa.attempt, reportedVerdict: result.verdict, authoritative: current && !stale } });
      return updated;
    })();
  }

  // --- Completion Buffer & Status Summary ---

  recordCompletion(params: {
    taskId: string;
    runId: string;
    baseCommit: string | null;
    outputCommit: string;
    qaStatus?: CompletionQaStatus;
    completedAt?: string;
  }): CompletionBufferEntry {
    const tx = this.db.transaction(() => {
      this.getTask(params.taskId);
      const id = makeId("CMP");
      const now = new Date().toISOString();
      const completedAt = params.completedAt ?? now;
      const qaStatus = params.qaStatus ?? "PENDING";

      const existing = this.db
        .prepare("SELECT * FROM completion_buffer WHERE run_id = ?")
        .get(params.runId) as CompletionBufferRow | undefined;

      if (existing) {
        this.db
          .prepare(
            `UPDATE completion_buffer
             SET base_commit = ?, output_commit = ?, qa_status = ?, updated_at = ?
             WHERE run_id = ?`,
          )
          .run(
            params.baseCommit,
            params.outputCommit,
            qaStatus,
            now,
            params.runId,
          );
        const updated = this.db
          .prepare("SELECT * FROM completion_buffer WHERE run_id = ?")
          .get(params.runId) as CompletionBufferRow;
        return rowToCompletionBuffer(updated);
      }

      this.db
        .prepare(
          `INSERT INTO completion_buffer (
             id, task_id, run_id, base_commit, output_commit, qa_status, completed_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.taskId,
          params.runId,
          params.baseCommit,
          params.outputCommit,
          qaStatus,
          completedAt,
          now,
        );

      this.events.append({
        type: "COMPLETION_RECORDED",
        entityType: "task",
        entityId: params.taskId,
        payload: {
          completionId: id,
          taskId: params.taskId,
          runId: params.runId,
          baseCommit: params.baseCommit,
          outputCommit: params.outputCommit,
          qaStatus,
          completedAt,
        },
      });

      const created = this.db
        .prepare("SELECT * FROM completion_buffer WHERE id = ?")
        .get(id) as CompletionBufferRow;
      return rowToCompletionBuffer(created);
    });

    return tx();
  }

  updateCompletionQaStatus(
    taskId: string,
    qaStatus: CompletionQaStatus,
    outputCommit?: string | null,
  ): number {
    const now = new Date().toISOString();
    const res = outputCommit
      ? this.db
          .prepare(
            `UPDATE completion_buffer
             SET qa_status = ?, updated_at = ?
             WHERE task_id = ? AND output_commit = ?`,
          )
          .run(qaStatus, now, taskId, outputCommit)
      : this.db
          .prepare(
            `UPDATE completion_buffer
             SET qa_status = ?, updated_at = ?
             WHERE id = (
               SELECT id FROM completion_buffer
               WHERE task_id = ?
               ORDER BY completed_at DESC
               LIMIT 1
             )`,
          )
          .run(qaStatus, now, taskId);
    return res.changes;
  }

  listCompletionBuffer(
    rawInput: CompletionListInput = {},
  ): CompletionBufferEntry[] {
    const input = CompletionListInputSchema.parse(rawInput);
    if (input.taskId) {
      const rows = this.db
        .prepare(
          `SELECT * FROM completion_buffer
           WHERE task_id = ?
           ORDER BY completed_at ASC
           LIMIT ?`,
        )
        .all(input.taskId, input.limit) as CompletionBufferRow[];
      return rows.map(rowToCompletionBuffer);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM completion_buffer
         ORDER BY completed_at ASC
         LIMIT ?`,
      )
      .all(input.limit) as CompletionBufferRow[];
    return rows.map(rowToCompletionBuffer);
  }

  getTaskAutomationStatus(): TaskAutomationStatus[] {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE status NOT IN ('DONE', 'CANCELLED', 'SPECULATIVE_DISCARDED') ORDER BY id").all() as TaskRow[];
    return rows.map(row => {
      const task = rowToTask(row);
      return { taskId: task.id, status: task.status, result: task.result, ...task.automation! };
    });
  }

  getTaskStatusCounts(): Record<string, number> {
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM tasks GROUP BY status")
      .all() as Array<{ status: string; count: number }>;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      counts[row.status] = row.count;
    }
    return counts;
  }

  // --- RCU Snapshots, Artifacts & Preparations ---

  createSnapshot(input: SnapshotCreateInput): SnapshotRecord {
    return this.snapshots.createSnapshot(input);
  }

  getSnapshot(snapshotId: string): SnapshotRecord {
    return this.snapshots.getSnapshot(snapshotId);
  }

  getLatestSnapshot(): SnapshotRecord | null {
    return this.snapshots.getLatestSnapshot();
  }

  listSnapshots(limit = 20): SnapshotRecord[] {
    return this.snapshots.listSnapshots(limit);
  }

  acquireSnapshot(snapshotId: string): SnapshotRecord {
    return this.snapshots.acquireSnapshot(snapshotId);
  }

  releaseSnapshot(snapshotId: string): SnapshotRecord {
    return this.snapshots.releaseSnapshot(snapshotId);
  }

  pinSnapshot(snapshotId: string, runId: string): SnapshotRecord {
    return this.db.transaction(() => {
      this.pinSnapshotReference(snapshotId, runId);
      return this.snapshots.getSnapshot(snapshotId);
    })();
  }

  pinSnapshotReference(snapshotId: string, runId: string): SnapshotReference {
    return this.db.transaction(() => {
      const run = this.getRun(runId);
      if (isTerminalAgentRunStatus(run.status) || run.baseSnapshotId !== snapshotId) throw new IssueQError("INVALID_STATE_TRANSITION", "Only an active run can pin its bound input", { runId, snapshotId });
      return this.snapshots.pinSnapshotReference(snapshotId, runId);
    }).immediate();
  }

  releaseRunSnapshot(runId: string): boolean {
    return this.snapshots.releaseRunSnapshot(runId);
  }

  /** The decision is durable before Git capture; only an unfinished capture may be enriched. */
  stageRunFinalization(input: RunFinalizationInput): RunFinalization {
    const outcome = RunFinalizationSchema.parse(input);
    return this.db.transaction(() => {
      this.getRun(outcome.runId);
      // Usage is evidence independent of which completion/cancellation decision won.
      const usage = TokenUsageSchema.safeParse(outcome.resultJson?.["tokenUsage"]);
      if (usage.success) this.events.append({ type: "RUN_USAGE_REPORTED", entityType: "agent_run", entityId: outcome.runId,
        idempotencyKey: `run-usage-tokens:${outcome.runId}`, payload: { tokenUsage: usage.data } });
      const costUsd = outcome.resultJson?.["costUsd"];
      if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0) this.events.append({ type: "RUN_USAGE_REPORTED", entityType: "agent_run", entityId: outcome.runId,
        idempotencyKey: `run-usage-cost:${outcome.runId}`, payload: { costUsd } });
      const existing = this.db.prepare("SELECT outcome_json, applied_at FROM run_finalizations WHERE run_id = ?").get(outcome.runId) as { outcome_json: string; applied_at: string | null } | undefined;
      if (existing) {
        const previous = RunFinalizationSchema.parse(JSON.parse(existing.outcome_json));
        if (existing.applied_at || !previous.capturePending) return previous;
        this.db.prepare("UPDATE run_finalizations SET outcome_json = ? WHERE run_id = ?").run(JSON.stringify(outcome), outcome.runId);
      } else {
        this.db.prepare("INSERT INTO run_finalizations(run_id, outcome_json, created_at) VALUES (?, ?, ?)").run(outcome.runId, JSON.stringify(outcome), new Date().toISOString());
      }
      return outcome;
    })();
  }

  listPendingRunFinalizations(): RunFinalization[] {
    return (this.db.prepare("SELECT outcome_json FROM run_finalizations WHERE applied_at IS NULL ORDER BY created_at, run_id").all() as Array<{ outcome_json: string }>)
      .map((row) => RunFinalizationSchema.parse(JSON.parse(row.outcome_json)));
  }

  listTerminalRuns(): AgentRunRecord[] {
    return (this.db.prepare("SELECT * FROM agent_runs WHERE status IN ('COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED') ORDER BY rowid").all() as AgentRunRow[]).map(rowToAgentRun);
  }

  /** Recovery visits only live ownership and resources actually observed by runtime. */
  listTerminalSnapshotPinRuns(): string[] {
    return (this.db.prepare(`SELECT p.run_id FROM snapshot_pins p JOIN agent_runs r ON r.id = p.run_id
      WHERE p.released_at IS NULL AND r.status IN ('COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED')`).all() as Array<{ run_id: string }>).map(row => row.run_id);
  }

  listTerminalWorktreeCleanupCandidates(worktreePaths: readonly string[]): Array<{ worktreePath: string; runId: string; taskId: string }> {
    const paths = [...new Set(worktreePaths)];
    const candidates: Array<{ worktreePath: string; runId: string; taskId: string }> = [];
    for (let offset = 0; offset < paths.length; offset += 500) {
      const batch = paths.slice(offset, offset + 500);
      const owners = this.db.prepare(`SELECT id, task_id AS taskId, worktree_path AS worktreePath, role, status FROM agent_runs
        WHERE worktree_path IN (${batch.map(() => "?").join(",")}) ORDER BY rowid DESC`).all(...batch) as Array<{ id: string; taskId: string; worktreePath: string; role: AgentRole; status: AgentRunStatus }>;
      const byPath = new Map<string, typeof owners>();
      for (const owner of owners) {
        const group = byPath.get(owner.worktreePath) ?? []; group.push(owner); byPath.set(owner.worktreePath, group);
      }
      for (const [worktreePath, group] of byPath) {
        // A reused path remains protected if any owner is active or a successful Coding/Repair result.
        if (group.some(owner => !isTerminalAgentRunStatus(owner.status) || (owner.status === "COMPLETED" && ["coding", "repair"].includes(owner.role)))) continue;
        candidates.push({ worktreePath, runId: group[0]!.id, taskId: group[0]!.taskId });
      }
    }
    return candidates;
  }

  findWorktreeOwner(worktreePath: string): { runId: string; taskId: string } | undefined {
    return this.db.prepare("SELECT id AS runId, task_id AS taskId FROM agent_runs WHERE worktree_path = ? ORDER BY rowid DESC LIMIT 1").get(worktreePath) as { runId: string; taskId: string } | undefined;
  }

  listTaskRefRecoveryHeads(referencedTaskIds: readonly string[]): Array<{ taskId: string; headCommit: string | null }> {
    const heads = this.db.prepare("SELECT id AS taskId, head_commit AS headCommit FROM tasks WHERE head_commit IS NOT NULL").all() as Array<{ taskId: string; headCommit: string | null }>;
    const ids = [...new Set(referencedTaskIds)];
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500);
      heads.push(...this.db.prepare(`SELECT id AS taskId, head_commit AS headCommit FROM tasks
        WHERE head_commit IS NULL AND id IN (${batch.map(() => "?").join(",")})`).all(...batch) as typeof heads);
    }
    return heads;
  }

  listUnreconciledTerminalRuns(): AgentRunRecord[] {
    return (this.db.prepare(`SELECT * FROM agent_runs WHERE legacy_finalization_pending = 1 AND status IN ('COMPLETED', 'FAILED', 'TIMEOUT', 'CANCELLED')
      AND NOT EXISTS (SELECT 1 FROM run_finalizations WHERE run_id = agent_runs.id) ORDER BY rowid`).all() as AgentRunRow[]).map(rowToAgentRun);
  }

  /** Run, Task, Completion, Snapshot, Prep / QA and owner pin are one SQLite commit. */
  applyRunFinalization(runId: string): AgentRunRecord {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT outcome_json, applied_at FROM run_finalizations WHERE run_id = ?").get(runId) as { outcome_json: string; applied_at: string | null } | undefined;
      if (!row) throw new IssueQError("NOT_FOUND", "Run finalization intent is missing", { runId });
      const current = this.getRun(runId);
      if (row.applied_at) return current;
      let outcome = RunFinalizationSchema.parse(JSON.parse(row.outcome_json));
      if (outcome.capturePending) throw new IssueQError("INVALID_STATE_TRANSITION", "External result capture is still pending", { runId });
      const task = this.getTask(current.taskId);
      // Late legacy repairs cannot advance or replace the current attempt's Task / preparation.
      const newer = this.db.prepare(`SELECT 1 FROM agent_runs WHERE task_id = ? AND role IN ('coding', 'repair', 'prep')
        AND rowid > (SELECT rowid FROM agent_runs WHERE id = ?) LIMIT 1`).get(task.id, runId);
      if (current.role === "prep" && outcome.status === "COMPLETED" && current.preparationSpecificationKey !== this.getTaskSpecificationKey(task.id)) {
        outcome = { ...outcome, status: "CANCELLED", reason: "preparation_specification_changed", summary: "Preparation task specification became obsolete", preparation: undefined };
        this.db.prepare("UPDATE run_finalizations SET outcome_json = ? WHERE run_id = ?").run(JSON.stringify(outcome), runId);
      }
      if (current.role === "prep" && outcome.status === "COMPLETED" && outcome.preparation && !newer && ["PREPARING", "REPREPARING"].includes(task.status)) {
        try { this.recordPreparedManifest(task.id, outcome.preparation.baseSnapshotId, outcome.preparation.manifest); }
        catch (error) {
          if (!(error instanceof IssueQError)) throw error;
          outcome = { ...outcome, status: "FAILED", exitCode: 1, summary: error.message, reason: "preparation_projection_rejected",
            resultJson: { ...outcome.resultJson, error: { code: error.code, message: error.message, details: error.details } } };
          this.db.prepare("UPDATE run_finalizations SET outcome_json = ? WHERE run_id = ?").run(JSON.stringify(outcome), runId);
        }
      }
      if (!isTerminalAgentRunStatus(current.status)) this.transitionRun(runId, outcome.status, {
        exitCode: outcome.exitCode, outputCommit: outcome.outputCommit, summary: outcome.summary, resultJson: outcome.resultJson,
      });
      else if (current.status === "COMPLETED" && outcome.status === "COMPLETED" && !current.outputCommit && outcome.outputCommit) this.transitionRun(runId, "COMPLETED", { outputCommit: outcome.outputCommit });
      const successful = outcome.status === "COMPLETED";
      if (current.role === "prep" && outcome.reason === "preparation_specification_changed" && !newer && ["BACKLOG", "READY", "PREPARING", "REPREPARING"].includes(task.status)) {
        this.artifactGraph.clear(task.id);
        this.db.prepare("UPDATE artifacts SET status = 'DISCARDED' WHERE task_id = ?").run(task.id);
        this.db.prepare("DELETE FROM task_preparations WHERE task_id = ?").run(task.id);
        this.db.prepare("DELETE FROM read_sets WHERE task_id = ? AND (artifact_id IS NULL OR artifact_id IN (SELECT id FROM artifacts WHERE logical_key IS NULL))").run(task.id);
        this.transitionTask(task.id, "BLOCKED", { reason: outcome.reason, extraPayload: { runId } });
        if (!this.getTask(task.id).headCommit) this.transitionTask(task.id, "READY", { reason: "obsolete_preparation_released", assignedWorktree: null });
      } else if ((current.role === "coding" || current.role === "repair") && successful && outcome.outputCommit) {
        const resultValid = this.isRunInputCurrent(runId);
        if (outcome.snapshot && !this.db.prepare("SELECT 1 FROM snapshots WHERE json_extract(manifest_json, '$.metadata.runId') = ? AND kind = 'task_result'").get(runId)) {
          this.createSnapshot({ ...outcome.snapshot, kind: "task_result", metadata: { ...outcome.snapshot.metadata, taskId: task.id, runId, resultValid, executionInput: current.inputVersions } });
        }
        if (!this.db.prepare("SELECT 1 FROM completion_buffer WHERE run_id = ?").get(runId)) {
          this.recordCompletion({ taskId: task.id, runId, baseCommit: current.baseCommit, outputCommit: outcome.outputCommit });
        }
        if (!resultValid) {
          this.db.prepare("UPDATE agent_runs SET input_valid = 0 WHERE id = ?").run(runId);
          this.db.prepare("UPDATE completion_buffer SET result_valid = 0, qa_status = 'STALE' WHERE run_id = ?").run(runId);
          if (!newer) this.invalidateDownstreamResults(task.id, true, "execution_input_changed");
        }
        if (resultValid && !newer && ((current.role === "coding" && task.status === "EXECUTING") || (current.role === "repair" && task.status === "REPAIRING"))) {
          this.transitionTask(task.id, "QA_PENDING", { headCommit: outcome.outputCommit, resultRunId: runId, reason: "commit_created", extraPayload: { runId } });
        }
      } else if (current.role === "prep" && successful && outcome.preparation && !newer &&
          (task.status === "PREPARING" || task.status === "REPREPARING")) {
        this.transitionTask(task.id, "PREPARED", { reason: "prep_completed", extraPayload: { runId, baseSnapshotId: outcome.preparation.baseSnapshotId } });
        const deps = this.checkTaskDependencies(task.id, "action", { requireQaForDependencies: outcome.requireQaForDependencies });
        if (!deps.satisfied) this.transitionTask(task.id, "WAITING_DEPENDENCY", { reason: "action_deps_unmet", extraPayload: { blockingTaskIds: deps.blockingTaskIds } });
      } else if (current.role === "integrator") {
        this.integrations.completeValidation(runId, outcome);
      } else if (current.role === "qa") {
        const qa = this.getQARunByAgentRunId(runId);
        if (qa) {
          this.completeQARun(qa.id, outcome.qa ?? { verdict: "INCONCLUSIVE", summary: outcome.summary });
        }
      } else if (!newer) {
        const cancelled = outcome.status === "CANCELLED";
        const exhausted = !cancelled && task.retryCount + 1 > this.loadConfig().maxRetries;
        const nextStatus = current.role === "coding" && task.status === "EXECUTING" ? (exhausted ? "BLOCKED" : "ACTION_READY") :
          current.role === "repair" && (task.status === "REPAIRING" || (current.automatic && task.status === "QA_FAILED")) ? (exhausted ? "BLOCKED" : "QA_FAILED") :
            current.role === "prep" && ["BACKLOG", "READY", "PREPARING", "REPREPARING"].includes(task.status) ? "BLOCKED" : null;
        if (nextStatus) {
          this.transitionTask(task.id, nextStatus, { reason: outcome.reason ?? "run_interrupted", incrementRetry: !cancelled, extraPayload: { runId } });
          if (current.automatic && current.role === "repair" && !cancelled && nextStatus === "QA_FAILED") {
            const config = this.loadConfig().workflow;
            const updatedTask = this.getTask(task.id);
            const blocker = automationBudgetBlocker(updatedTask, config);
            if (blocker) this.blockTaskAutomation(task.id, blocker);
            else this.db.prepare("UPDATE tasks SET next_attempt_at = ? WHERE id = ?").run(workflowRetryAt(config, updatedTask.automation?.repairAttempts ?? 1), task.id);
          }
        }
      }
      this.releaseRunSnapshot(runId);
      this.db.prepare("UPDATE run_finalizations SET applied_at = ? WHERE run_id = ?").run(new Date().toISOString(), runId);
      return this.getRun(runId);
    })();
  }

  finishInterruptedRun(runId: string, status: "CANCELLED" | "TIMEOUT" | "FAILED", summary: string, reason: string, patch: { exitCode?: number; resultJson?: Record<string, unknown> } = {}): AgentRunRecord {
    const current = this.getRun(runId);
    if (isTerminalAgentRunStatus(current.status)) return current;
    this.stageRunFinalization({ runId, status, summary, reason, ...patch });
    return this.applyRunFinalization(runId);
  }

  registerArtifact(input: ArtifactRegisterInput): ArtifactRecord {
    return this.snapshots.registerArtifact(input);
  }

  listArtifacts(input: ArtifactListInput = {}): ArtifactRecord[] {
    return this.snapshots.listArtifacts(input);
  }

  updateTaskArtifactsStatus(taskId: string, status: ArtifactStatus): number {
    return this.snapshots.updateTaskArtifactsStatus(taskId, status);
  }

  recordPreparedManifest(
    taskId: string,
    baseSnapshotId: string,
    manifest: PreparedManifestInput,
  ): {
    preparation: TaskPreparationRecord;
    artifacts: ArtifactRecord[];
    readSets: ReadSetRecord[];
  } {
    const parsed = PreparedManifestSchema.parse(manifest);
    return this.db.transaction(() => {
      const specificationKey = this.getTaskSpecificationKey(taskId);
      if (parsed.mode === "patch" && this.getTaskPreparation(taskId)?.specificationKey !== specificationKey) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Task specification changed; full Preparation is required");
      const graph = parsed.mode === "patch" || parsed.artifacts.some(artifact => artifact.logicalKey !== undefined || artifact.read_set !== undefined || artifact.dependsOn !== undefined);
      if (!graph) this.artifactGraph.clear(taskId);
      const result = graph ? this.artifactGraph.record(taskId, baseSnapshotId, parsed) : this.snapshots.recordPreparedManifest(taskId, baseSnapshotId, parsed);
      this.db.prepare("UPDATE task_preparations SET specification_key = ? WHERE task_id = ?").run(specificationKey, taskId);
      return { ...result, preparation: this.getTaskPreparation(taskId)! };
    })();
  }

  getTaskPreparation(taskId: string): TaskPreparationRecord | null {
    this.getTask(taskId);
    return this.snapshots.getTaskPreparation(taskId);
  }

  listReadSets(taskId: string): ReadSetRecord[] {
    return this.snapshots.listReadSets(taskId);
  }

  validateTaskPreparation(
    taskId: string,
    targetSnapshotId?: string,
  ): TaskValidationOutput {
    const tx = this.db.transaction(() => {
      const current = this.getTask(taskId);
      const previousStatus = current.status;
      if (
        previousStatus !== "PREPARED" &&
        previousStatus !== "WAITING_DEPENDENCY" &&
        previousStatus !== "ACTION_READY" &&
        previousStatus !== "VALIDATING"
      ) {
        throw new IssueQError(
          "INVALID_STATE_TRANSITION",
          `Cannot validate task ${taskId} in state ${previousStatus} (expected PREPARED, WAITING_DEPENDENCY, or VALIDATING)`,
          { taskId, status: previousStatus },
        );
      }

      const preparation = this.getTaskPreparation(taskId);
      if (!preparation) {
        throw new IssueQError(
          "NOT_FOUND",
          `No preparation manifest found for task ${taskId}`,
          { taskId },
        );
      }

      const baseSnapshot = this.getSnapshot(preparation.baseSnapshotId);
      const targetSnapshot = targetSnapshotId
        ? this.getSnapshot(targetSnapshotId)
        : (this.getLatestSnapshot() ?? baseSnapshot);
      const readSets = this.listReadSets(taskId);

      if (previousStatus !== "VALIDATING") {
        this.transitionTask(taskId, "VALIDATING", {
          reason: "validation_started",
          extraPayload: {
            baseSnapshotId: baseSnapshot.id,
            targetSnapshotId: targetSnapshot.id,
          },
        });
      }

      const graph = Object.keys(this.artifactGraph.getHeads(taskId)).length > 0;
      const specificationChanged = preparation.specificationKey !== this.getTaskSpecificationKey(taskId);
      const decision = specificationChanged ? {
        valid: false, changedFiles: [], invalidatedReadSets: [], boundaryViolations: [], deferredRefreshed: [], reasons: ["preparation_specification_changed"],
        ...(graph ? { invalidatedArtifactKeys: this.artifactGraph.invalidateSpecification(taskId), reusedArtifactKeys: [] } : {}),
      } : graph ? this.artifactGraph.validate(taskId, targetSnapshot) : SnapshotValidator.validate({
        baseSnapshot,
        targetSnapshot,
        readSets,
        preparation,
      });

      const nextStatus: TaskStatus = decision.valid
        ? "ACTION_READY"
        : "REPREPARING";
      if (specificationChanged) this.db.prepare("UPDATE task_preparations SET reprepare_json = NULL WHERE task_id = ?").run(taskId);

      this.db.prepare("UPDATE task_preparations SET validated_snapshot_id = ? WHERE task_id = ?")
        .run(decision.valid ? targetSnapshot.id : null, taskId);

      if (!graph) this.db
        .prepare(
          `UPDATE artifacts
           SET status = ?
           WHERE task_id = ? AND status != 'DISCARDED'`,
        )
        .run(decision.valid ? "VALID" : "INVALID", taskId);

      this.transitionTask(taskId, nextStatus, {
        reason: decision.valid ? "validation_passed" : "validation_failed",
        extraPayload: {
          baseSnapshotId: baseSnapshot.id,
          targetSnapshotId: targetSnapshot.id,
          invalidatedReadSets: decision.invalidatedReadSets,
          boundaryViolations: decision.boundaryViolations,
          deferredRefreshed: decision.deferredRefreshed,
          ...(graph ? { invalidatedArtifactKeys: decision.invalidatedArtifactKeys, reusedArtifactKeys: decision.reusedArtifactKeys } : {}),
        },
      });

      this.events.append({
        type: decision.valid ? "VALIDATION_PASSED" : "VALIDATION_FAILED",
        entityType: "task",
        entityId: taskId,
        payload: {
          taskId,
          baseSnapshotId: baseSnapshot.id,
          targetSnapshotId: targetSnapshot.id,
          changedFiles: decision.changedFiles,
          invalidatedReadSets: decision.invalidatedReadSets,
          boundaryViolations: decision.boundaryViolations,
          deferredRefreshed: decision.deferredRefreshed,
          reasons: decision.reasons,
          ...(graph ? { invalidatedArtifactKeys: decision.invalidatedArtifactKeys, reusedArtifactKeys: decision.reusedArtifactKeys } : {}),
        },
      });

      return {
        taskId,
        valid: decision.valid,
        baseSnapshotId: baseSnapshot.id,
        targetSnapshotId: targetSnapshot.id,
        previousStatus,
        nextStatus,
        changedFiles: decision.changedFiles,
        invalidatedReadSets: decision.invalidatedReadSets,
        boundaryViolations: decision.boundaryViolations,
        deferredRefreshed: decision.deferredRefreshed,
        reasons: decision.reasons,
        ...(graph ? { invalidatedArtifactKeys: decision.invalidatedArtifactKeys, reusedArtifactKeys: decision.reusedArtifactKeys } : {}),
      };
    });

    return tx();
  }

  // --- Events ---

  readEvents(rawInput: Partial<EventReadInput> = {}): EventReadOutput {
    const input = EventReadInputSchema.parse(rawInput);
    return this.events.readSince(input);
  }
}
