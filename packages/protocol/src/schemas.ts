import { z } from "zod";
import { RepositoryPathSchema, RepositoryFileSchema, RepositoryHashesSchema } from "./paths.js";
import {
  AgentRoleSchema,
  AgentRunStatusSchema,
  ArtifactKindSchema,
  ArtifactStatusSchema,
  DependencyStageSchema,
  EventTypeSchema,
  ErrorCodeSchema,
  QARunStatusSchema,
  ReadPolicySchema,
  TaskStatusSchema,
} from "./enums.js";

// --- Workflow & Daemon ---

export const WorkflowInitInputSchema = z.object({
  repoRoot: z.string().min(1).optional(),
  force: z.boolean().default(false),
});
export type WorkflowInitInput = z.infer<typeof WorkflowInitInputSchema>;

export const WorkflowInitOutputSchema = z.object({
  repoRoot: z.string(),
  stateDir: z.string(),
  dbPath: z.string(),
  headCommit: z.string().nullable(),
  alreadyInitialized: z.boolean(),
});
export type WorkflowInitOutput = z.infer<typeof WorkflowInitOutputSchema>;

export const DaemonStatusOutputSchema = z.object({
  running: z.boolean(),
  pid: z.number().int().nullable(),
  socketPath: z.string(),
  startedAt: z.string().nullable(),
  activeRuns: z.number().int().nonnegative(),
});
export type DaemonStatusOutput = z.infer<typeof DaemonStatusOutputSchema>;

// --- Tasks ---

export const TaskAutomationStateSchema = z.object({
  paused: z.boolean(),
  repairAttempts: z.number().int().nonnegative(),
  qaInfraRetries: z.number().int().nonnegative(),
  nextAttemptAt: z.string().nullable(),
  blockedReason: z.string().nullable(),
});
export type TaskAutomationState = z.infer<typeof TaskAutomationStateSchema>;

export const TaskResultStateSchema = z.object({ valid: z.boolean(), runId: z.string().nullable(), reason: z.string().nullable() });
export type TaskResultState = z.infer<typeof TaskResultStateSchema>;

export const ExecutionInputSchema = z.object({
  artifactVersions: z.array(z.object({ taskId: z.string(), logicalKey: z.string(), id: z.string(), contentHash: z.string().nullable() })).optional(),
  taskId: z.string(),
  rootCommit: z.string().nullable(),
  dependencies: z.array(z.object({ taskId: z.string(), commit: z.string(), resultValid: z.boolean() })),
  actionEdges: z.array(z.object({ taskId: z.string(), dependsOnTaskId: z.string(), requiredArtifactType: z.string().nullable() })),
  inputKey: z.string(),
});
export type ExecutionInput = z.infer<typeof ExecutionInputSchema>;

export const TaskAutomationStatusSchema = TaskAutomationStateSchema.extend({
  taskId: z.string(),
  status: TaskStatusSchema,
  result: TaskResultStateSchema.optional(),
});
export type TaskAutomationStatus = z.infer<typeof TaskAutomationStatusSchema>;

export const TaskRecordSchema = z.object({
  result: TaskResultStateSchema.optional(),
  automation: TaskAutomationStateSchema.optional(),
  currentQaRunId: z.string().nullable().optional(),
  id: z.string(),
  title: z.string(),
  description: z.string(),
  status: TaskStatusSchema,
  priority: z.number().int(),
  speculativeAllowed: z.boolean(),
  acceptanceCriteria: z.array(z.string()),
  assignedWorktree: z.string().nullable(),
  headCommit: z.string().nullable(),
  retryCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const TaskCreateInputSchema = z.object({
  id: z.string().min(1).optional(),
  title: z.string().min(1),
  description: z.string().default(""),
  priority: z.number().int().min(0).max(100).default(50),
  speculativeAllowed: z.boolean().default(true),
  acceptanceCriteria: z.array(z.string()).default([]),
  initialStatus: z.enum(["BACKLOG", "READY"]).default("READY"),
});
export type TaskCreateInput = z.input<typeof TaskCreateInputSchema>;

export const TaskGetInputSchema = z.object({
  taskId: z.string().min(1),
});
export type TaskGetInput = z.infer<typeof TaskGetInputSchema>;

export const TaskListInputSchema = z.object({
  status: TaskStatusSchema.optional(),
  limit: z.number().int().min(1).max(500).default(100),
});
export type TaskListInput = z.infer<typeof TaskListInputSchema>;

export const TaskUpdateInputSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().min(1).optional(),
  description: z.string().optional(),
  priority: z.number().int().min(0).max(100).optional(),
  status: TaskStatusSchema.optional(),
  speculativeAllowed: z.boolean().optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  headCommit: z.string().nullable().optional(),
  assignedWorktree: z.string().nullable().optional(),
});
export type TaskUpdateInput = z.infer<typeof TaskUpdateInputSchema>;

export const TaskAutomationInputSchema = z.object({
  taskId: z.string().min(1),
  operation: z.enum(["pause", "resume", "reset"]),
});
export type TaskAutomationInput = z.infer<typeof TaskAutomationInputSchema>;

export const TaskRedoInputSchema = z.object({ taskId: z.string().min(1) });
export type TaskRedoInput = z.infer<typeof TaskRedoInputSchema>;

// --- Task Dependencies (DAG) ---

export const TaskDependencyRecordSchema = z.object({
  taskId: z.string(),
  dependsOnTaskId: z.string(),
  depStage: DependencyStageSchema,
  requiredArtifactType: z.string().nullable(),
  createdAt: z.string(),
});
export type TaskDependencyRecord = z.infer<typeof TaskDependencyRecordSchema>;

export const TaskDepAddInputSchema = z.object({
  taskId: z.string().min(1),
  dependsOnTaskId: z.string().min(1),
  depStage: DependencyStageSchema.default("action"),
  requiredArtifactType: ArtifactKindSchema.nullable().optional(),
});
export type TaskDepAddInput = z.input<typeof TaskDepAddInputSchema>;

export const TaskDepRemoveInputSchema = z.object({
  taskId: z.string().min(1),
  dependsOnTaskId: z.string().min(1),
  depStage: DependencyStageSchema.optional(),
});
export type TaskDepRemoveInput = z.input<typeof TaskDepRemoveInputSchema>;

export const TaskDepListInputSchema = z.object({
  taskId: z.string().min(1).optional(),
  depStage: DependencyStageSchema.optional(),
});
export type TaskDepListInput = z.input<typeof TaskDepListInputSchema>;

export const TaskDepCheckInputSchema = z.object({
  taskId: z.string().min(1),
  depStage: DependencyStageSchema.default("action"),
});
export type TaskDepCheckInput = z.input<typeof TaskDepCheckInputSchema>;

export const TaskDependencyCheckOutputSchema = z.object({
  taskId: z.string(),
  stage: DependencyStageSchema,
  satisfied: z.boolean(),
  blockingTaskIds: z.array(z.string()),
  blockingReasons: z.array(z.object({ taskId: z.string(), reason: z.enum(["upstream_status", "upstream_result_stale", "required_artifact_unavailable"]), requiredArtifactType: z.string().nullable() })),
  dependencies: z.array(TaskDependencyRecordSchema),
});
export type TaskDependencyCheckOutput = z.infer<
  typeof TaskDependencyCheckOutputSchema
>;

// --- Agent Runs ---

export const RunErrorSchema = z.object({ code: ErrorCodeSchema, message: z.string(), details: z.record(z.unknown()).optional() });

export const AgentRunRecordSchema = z.object({
  speculative: z.boolean().optional(),
  preparationSpecificationKey: z.string().nullable().optional(),
  inputVersions: ExecutionInputSchema.nullable().optional(),
  inputValid: z.boolean().optional(),
  automatic: z.boolean().optional(),
  error: RunErrorSchema.nullable().optional(),
  id: z.string(),
  taskId: z.string(),
  role: AgentRoleSchema,
  adapter: z.string(),
  status: AgentRunStatusSchema,
  worktreePath: z.string().nullable(),
  baseCommit: z.string().nullable(),
  baseSnapshotId: z.string().nullable().optional(),
  outputCommit: z.string().nullable(),
  pid: z.number().int().nullable(),
  leaseExpiresAt: z.string().nullable(),
  heartbeatAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  logPath: z.string().nullable(),
  summary: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentRunRecord = z.infer<typeof AgentRunRecordSchema>;

export const RunSpawnInputSchema = z.object({
  idempotencyKey: z.string().min(1).max(200).optional(),
  taskId: z.string().min(1),
  role: AgentRoleSchema.default("coding"),
  adapter: z.string().min(1).default("mock"),
  instructions: z.string().default(""),
  timeoutMs: z.number().int().min(1000).max(3_600_000).default(300_000),
  createWorktree: z.boolean().default(true),
});
export type RunSpawnInput = z.infer<typeof RunSpawnInputSchema>;

export const RunStatusInputSchema = z.object({
  runId: z.string().min(1),
});
export type RunStatusInput = z.infer<typeof RunStatusInputSchema>;

export const RunCancelInputSchema = z.object({
  runId: z.string().min(1),
});
export type RunCancelInput = z.infer<typeof RunCancelInputSchema>;

export const RunListInputSchema = z.object({
  taskId: z.string().min(1).optional(), role: AgentRoleSchema.optional(), status: AgentRunStatusSchema.optional(),
  limit: z.number().int().min(1).max(500).default(50),
}).strict();
export type RunListInput = z.input<typeof RunListInputSchema>;

export const RunWaitInputSchema = z.object({
  runId: z.string().min(1),
  timeoutMs: z.number().int().min(100).max(3_600_000).optional(),
  pollIntervalMs: z.number().int().min(20).max(10_000).default(150),
});
export type RunWaitInput = z.infer<typeof RunWaitInputSchema>;

// --- QA Runs ---

export const QARunRecordSchema = z.object({
  specificationKey: z.string().nullable().optional(),
  report: z.lazy(() => QAReportSchema).nullable().optional(),
  attempt: z.number().int().positive().default(1),
  reportedVerdict: z.enum(["PASSED", "FAILED", "INCONCLUSIVE"]).nullable().default(null),
  id: z.string(),
  taskId: z.string(),
  agentRunId: z.string().nullable(),
  targetCommit: z.string(),
  phase: z.enum(["task_qa", "integration_qa"]),
  status: QARunStatusSchema,
  summary: z.string().nullable(),
  reportPath: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type QARunRecord = z.infer<typeof QARunRecordSchema>;

export const QAVerdictSchema = z.enum(["PASSED", "FAILED", "INCONCLUSIVE"]);
export type QAVerdict = z.infer<typeof QAVerdictSchema>;

export const QAReportDefectSchema = z.object({
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  message: z.string().min(1),
  suggestion: z.string().optional(),
});
export type QAReportDefect = z.infer<typeof QAReportDefectSchema>;

export const QAReportSchema = z.object({
  verdict: QAVerdictSchema,
  summary: z.string().default(""),
  defects: z.array(QAReportDefectSchema).optional(),
  details: z.record(z.unknown()).optional(),
});
export type QAReport = z.infer<typeof QAReportSchema>;

export const RepairInputManifestSchema = z.object({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  targetCommit: z.string().min(1),
  qaRunId: z.string().nullable(),
  qaReport: QAReportSchema,
  acceptanceCriteria: z.array(z.string()),
});
export type RepairInputManifest = z.infer<typeof RepairInputManifestSchema>;

export const QaSubmitInputSchema = z.object({
  idempotencyKey: z.string().min(1).max(200).optional(),
  taskId: z.string().min(1),
  targetCommit: z.string().min(1).optional(),
  adapter: z.string().min(1).default("mock"),
  instructions: z.string().default(""),
  timeoutMs: z.number().int().min(1000).max(3_600_000).default(300_000),
});
export type QaSubmitInput = z.infer<typeof QaSubmitInputSchema>;

export const QaGetInputSchema = z.object({
  qaRunId: z.string().min(1),
});
export type QaGetInput = z.infer<typeof QaGetInputSchema>;

export const QaListInputSchema = z.object({
  taskId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(500).default(50),
});
export type QaListInput = z.infer<typeof QaListInputSchema>;

export const QaSubmitOutputSchema = z.object({
  qaRun: QARunRecordSchema,
  agentRun: AgentRunRecordSchema,
});
export type QaSubmitOutput = z.infer<typeof QaSubmitOutputSchema>;

// --- CLI Adapter Config ---

export const CliAdapterTemplateSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  stdinMode: z.enum(["instructions", "none"]).optional(),
  capabilities: z.array(AgentRoleSchema).optional(),
  env: z.record(z.string()).optional(),
  outputFormat: z.enum(["text", "json"]).default("text"),
  killGraceMs: z.number().int().min(50).max(60_000).optional(),
});
export type CliAdapterTemplate = z.infer<typeof CliAdapterTemplateSchema>;
export type CliAdapterTemplateInput = z.input<typeof CliAdapterTemplateSchema>;

const quota = z.number().finite().int().nonnegative();
// Full local branch refs only: never accept revision expressions or remote refs.
export const IntegrationTargetRefSchema = z.string().startsWith("refs/heads/").refine(ref =>
  !/[\x00-\x20\x7f~^:?*\[\\]/.test(ref) && !ref.includes("..") && !ref.includes("@{") &&
  ref.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock")),
"must be a valid full local branch ref");
export const CiCommandSchema = z.array(z.string().refine(arg => !arg.includes("\0"), "NUL is not allowed"))
  .min(1, "CI command must contain an executable").refine(args => !!args[0]?.trim(), "CI command must contain an executable");
export const IntegrationConfigSchema = z.object({
  targetRef: IntegrationTargetRefSchema.default("refs/heads/issueq/integration"),
  ciCommand: CiCommandSchema.optional(),
  timeoutMs: z.number().finite().int().positive().max(3_600_000).default(600_000),
}).strict();
export const WorkflowConfigSchema = z.object({
  autoQa: z.boolean().default(false),
  autoRepair: z.boolean().default(false),
  maxRepairAttempts: quota.default(2),
  maxQaInfraRetries: quota.default(2),
  retryBackoffMs: quota.default(1_000),
  maxBackoffMs: quota.default(60_000),
  qaAdapter: z.string().min(1).optional(),
  repairAdapter: z.string().min(1).optional(),
  qaInstructions: z.string().default(""),
  repairInstructions: z.string().default(""),
}).strict();
export type WorkflowConfig = z.infer<typeof WorkflowConfigSchema>;
export const SpeculationPolicySchema = z.object({
  mode: z.enum(["static", "measured"]).default("static"),
  minSamples: z.number().int().min(1).max(200).default(3),
  windowSize: z.number().int().min(1).max(200).default(20),
  wasteBudgetMs: z.number().finite().nonnegative().max(3_600_000).default(500),
}).strict().refine(policy => policy.minSamples <= policy.windowSize, "minSamples must not exceed windowSize");
export type SpeculationPolicy = z.infer<typeof SpeculationPolicySchema>;
export const SpeculationDecisionSchema = z.object({
  mode: z.enum(["static", "measured"]), configuredBudget: z.number().int().nonnegative(), effectiveBudget: z.number().int().nonnegative(),
  samples: z.number().int().nonnegative(), invalidatedSamples: z.number().int().nonnegative(),
  medianPrepMs: z.number().nullable(), riskRate: z.number().nullable(),
  reason: z.enum(["static", "insufficient_evidence", "measured"]),
});
export type SpeculationDecision = z.infer<typeof SpeculationDecisionSchema>;
export const SchedulerConfigSchema = z.object({
  enabled: z.boolean().default(false), tickIntervalMs: z.number().finite().int().min(50).default(500),
  requireQaForDependencies: z.boolean().default(false), downstreamWeight: z.number().finite().nonnegative().default(15),
  waitTimeBoostPerSec: z.number().finite().nonnegative().default(0.5), maxWaitTimeBoost: z.number().finite().nonnegative().default(40),
  speculativePrepEnabled: z.boolean().default(false), speculativeBudget: quota.default(2),
  speculationPolicy: SpeculationPolicySchema.default({}),
}).strict();
export type SchedulerConfig = z.infer<typeof SchedulerConfigSchema>;
export const IssueQConfigSchema = z.object({
  version: z.literal(1).default(1),
  concurrency: z.object({ planner: quota.default(2), prep: quota.default(3), coding: quota.default(4),
    qa: quota.default(3), repair: quota.default(2), integrator: quota.default(1) }).strict().default({}),
  maxWorktrees: quota.default(8), defaultAdapter: z.string().min(1).default("mock"), maxRetries: quota.default(2),
  leaseMs: z.number().finite().int().min(500).default(30_000),
  heartbeatIntervalMs: z.number().finite().int().min(100).default(5_000),
  scheduler: SchedulerConfigSchema.default({}), cliAdapters: z.array(CliAdapterTemplateSchema.strict()).default([]),
  retention: z.object({ worktreeMs: quota.default(86_400_000), refMs: quota.default(604_800_000) }).strict().default({}),
  workflow: WorkflowConfigSchema.default({}),
  integration: IntegrationConfigSchema.default({}),
}).strict().superRefine((config, ctx) => {
  if (config.heartbeatIntervalMs >= config.leaseMs) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["heartbeatIntervalMs"], message: "must be less than leaseMs" });
  const names = new Set(["mock", "shell"]);
  config.cliAdapters.forEach((adapter, index) => {
    if (names.has(adapter.name)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cliAdapters", index, "name"], message: "duplicate or reserved adapter name" });
    names.add(adapter.name);
    for (const arg of adapter.args) for (const match of arg.matchAll(/\{\{([^}]+)\}\}/g)) {
      if (!["instructions", "workspace", "taskId", "runId", "role", "logPath", "baseCommit", "qaReportPath"].includes(match[1]!)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["cliAdapters", index, "args"], message: `unknown placeholder ${match[0]}` });
    }
  });
  if (!names.has(config.defaultAdapter)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["defaultAdapter"], message: "must name a built-in or configured CLI adapter" });
  if (config.workflow.maxBackoffMs < config.workflow.retryBackoffMs) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["workflow", "maxBackoffMs"], message: "must be at least retryBackoffMs" });
  for (const role of ["qa", "repair"] as const) {
    const adapter = config.workflow[`${role}Adapter`] ?? config.defaultAdapter;
    if (!names.has(adapter)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["workflow", `${role}Adapter`], message: "must name a built-in or configured CLI adapter" });
    if ((role === "qa" ? config.workflow.autoQa : config.workflow.autoRepair) && adapter === "shell" && !config.workflow[`${role}Instructions`].trim()) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["workflow", `${role}Instructions`], message: "automatic Shell workers require explicit instructions" });
    const template = config.cliAdapters.find(item => item.name === adapter);
    if (template?.capabilities && !template.capabilities.includes(role) && (role === "qa" ? config.workflow.autoQa : config.workflow.autoRepair)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["workflow", `${role}Adapter`], message: `adapter must support ${role}` });
  }
});
export type IssueQConfig = z.infer<typeof IssueQConfigSchema>;
export const ConfigStatusSchema = z.object({
  effective: IssueQConfigSchema, configured: IssueQConfigSchema, restartRequired: z.boolean(),
  hotReloadFields: z.array(z.string()),
});
export type ConfigStatus = z.infer<typeof ConfigStatusSchema>;

// --- Events ---

export const EventRecordSchema = z.object({
  seq: z.number().int().positive(),
  type: EventTypeSchema,
  entityType: z.string(),
  entityId: z.string(),
  payload: z.record(z.unknown()),
  createdAt: z.string(),
});
export type EventRecord = z.infer<typeof EventRecordSchema>;

export const EventReadInputSchema = z.object({
  since: z.number().int().nonnegative().optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(500).default(50),
  advanceCursor: z.boolean().default(true),
});
export type EventReadInput = z.infer<typeof EventReadInputSchema>;

export const EventReadOutputSchema = z.object({
  events: z.array(EventRecordSchema),
  lastSeq: z.number().int().nonnegative(),
  cursor: z.string().nullable(),
});
export type EventReadOutput = z.infer<typeof EventReadOutputSchema>;

export const EventWaitInputSchema = z.object({
  since: z.number().int().safe().nonnegative().optional(),
  cursor: z.string().min(1).max(128).optional(),
  types: z.array(EventTypeSchema).min(1).max(64).optional(),
  entityType: z.string().min(1).max(128).optional(),
  entityId: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(500).default(50),
  timeoutMs: z.number().int().min(0).max(30_000).default(30_000),
}).strict();
export type EventWaitInput = z.input<typeof EventWaitInputSchema>;
export type ParsedEventWaitInput = z.output<typeof EventWaitInputSchema>;
export const EventWaitOutputSchema = EventReadOutputSchema.extend({ timedOut: z.boolean() });
export type EventWaitOutput = z.infer<typeof EventWaitOutputSchema>;

// --- Resource Scoreboard ---

export const RoleSlotSnapshotSchema = z.object({
  role: AgentRoleSchema,
  active: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
  available: z.number().int().nonnegative(),
});
export type RoleSlotSnapshot = z.infer<typeof RoleSlotSnapshotSchema>;

export const WorktreeSlotSnapshotSchema = z.object({
  active: z.number().int().nonnegative(),
  retained: z.number().int().nonnegative().optional(),
  limit: z.number().int().nonnegative(),
  available: z.number().int().nonnegative(),
});
export type WorktreeSlotSnapshot = z.infer<typeof WorktreeSlotSnapshotSchema>;

export const ResourceScoreboardSnapshotSchema = z.object({
  roles: z.object({
    planner: RoleSlotSnapshotSchema,
    prep: RoleSlotSnapshotSchema,
    coding: RoleSlotSnapshotSchema,
    qa: RoleSlotSnapshotSchema,
    repair: RoleSlotSnapshotSchema,
    integrator: RoleSlotSnapshotSchema,
  }),
  worktrees: WorktreeSlotSnapshotSchema,
  totalActiveRuns: z.number().int().nonnegative(),
  backpressured: z.boolean(),
  backpressureReasons: z.array(z.string()),
});
export type ResourceScoreboardSnapshot = z.infer<
  typeof ResourceScoreboardSnapshotSchema
>;

// --- Issue Queue & Scheduler ---

export const IssueQueueItemSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  status: TaskStatusSchema,
  role: AgentRoleSchema,
  basePriority: z.number().int(),
  downstreamFanout: z.number().int().nonnegative(),
  waitSeconds: z.number().nonnegative(),
  score: z.number(),
  reason: z.string(),
});
export type IssueQueueItem = z.infer<typeof IssueQueueItemSchema>;

export const SchedulerStateOutputSchema = z.object({
  speculation: SpeculationDecisionSchema.optional(),
  enabled: z.boolean(),
  running: z.boolean(),
  tickIntervalMs: z.number().int().positive(),
  lastTickAt: z.string().nullable(),
  dispatchedCount: z.number().int().nonnegative(),
  lastProcessedSeq: z.number().int().nonnegative(),
});
export type SchedulerStateOutput = z.infer<typeof SchedulerStateOutputSchema>;

export const SchedulerTickOutputSchema = z.object({
  state: SchedulerStateOutputSchema,
  dispatched: z.array(AgentRunRecordSchema),
});
export type SchedulerTickOutput = z.infer<typeof SchedulerTickOutputSchema>;

// --- Completion Buffer & Workflow Status ---

export const CompletionQaStatusSchema = z.enum([
  "PENDING",
  "QUEUED",
  "RUNNING",
  "PASSED",
  "FAILED",
  "INCONCLUSIVE",
  "STALE",
]);
export type CompletionQaStatus = z.infer<typeof CompletionQaStatusSchema>;

export const CompletionBufferEntrySchema = z.object({
  resultValid: z.boolean().optional(),
  id: z.string(),
  taskId: z.string(),
  runId: z.string(),
  baseCommit: z.string().nullable(),
  outputCommit: z.string(),
  qaStatus: CompletionQaStatusSchema,
  completedAt: z.string(),
  updatedAt: z.string(),
});
export type CompletionBufferEntry = z.infer<typeof CompletionBufferEntrySchema>;

export const CompletionListInputSchema = z.object({
  taskId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(500).default(50),
});
export type CompletionListInput = z.input<typeof CompletionListInputSchema>;

export const DiagnosticRecordSchema = z.object({
  seq: z.number(), createdAt: z.string(), taskId: z.string().nullable(), runId: z.string().nullable(),
  stage: z.string(), code: ErrorCodeSchema, message: z.string(),
});
export type DiagnosticRecord = z.infer<typeof DiagnosticRecordSchema>;
export const StorageStatusSchema = z.object({ actualWorktrees: quota, retainedWorktrees: quota, worktreeBytes: quota, artifactBytes: quota });
export type StorageStatus = z.infer<typeof StorageStatusSchema>;
export const GcInputSchema = z.object({ apply: z.boolean().default(false) }).strict();
export const GcItemSchema = z.object({ kind: z.enum(["worktree", "ref"]), target: z.string(), reason: z.string() });
export const GcOutputSchema = z.object({ apply: z.boolean(), candidates: z.array(GcItemSchema), protected: z.array(GcItemSchema), removed: z.array(z.string()), errors: z.array(z.object({ target: z.string(), message: z.string() })) });
export type GcOutput = z.infer<typeof GcOutputSchema>;

// Integration has its own lifecycle; Task DONE is not proof of delivery to a given target.
export const IntegrationStatusSchema = z.enum(["QUEUED", "BUILDING", "VALIDATING", "WAITING_APPROVAL", "APPROVED", "DELIVERING", "DELIVERED", "FAILED", "STALE"]);
export type IntegrationStatus = z.infer<typeof IntegrationStatusSchema>;
export const IntegrationRequestInputSchema = z.object({
  taskId: z.string().min(1), targetRef: IntegrationTargetRefSchema.optional(), ciCommand: CiCommandSchema.optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();
export type IntegrationRequestInput = z.infer<typeof IntegrationRequestInputSchema>;
export const IntegrationGetInputSchema = z.object({ integrationId: z.string().min(1) }).strict();
export const IntegrationListInputSchema = z.object({
  taskId: z.string().min(1).optional(), targetRef: IntegrationTargetRefSchema.optional(), status: IntegrationStatusSchema.optional(),
  limit: z.number().int().min(1).max(500).default(50),
}).strict();
export type IntegrationListInput = z.input<typeof IntegrationListInputSchema>;
export const IntegrationApproveInputSchema = z.object({
  integrationId: z.string().min(1), candidateCommit: z.string().min(1), validationId: z.string().min(1), approver: z.string().trim().min(1),
}).strict();
export type IntegrationApproveInput = z.infer<typeof IntegrationApproveInputSchema>;
export const IntegrationBuildSchema = z.object({ runId: z.string(), targetCommit: z.string().nullable(), baseCommit: z.string(), worktreePath: z.string(), logPath: z.string() });
export const IntegrationCandidateSchema = z.object({
  key: z.string(), commit: z.string(), ref: z.string(), snapshotId: z.string(), sourceCommit: z.string(), targetCommit: z.string().nullable(),
});
export const IntegrationValidationSchema = z.object({
  id: z.string(), runId: z.string(), candidateKey: z.string(), report: QAReportSchema.nullable(), reportHash: z.string().nullable(), completedAt: z.string().nullable(),
});
export const IntegrationApprovalSchema = z.object({
  id: z.string(), approver: z.string(), sourceCommit: z.string(), targetCommit: z.string().nullable(), candidateKey: z.string(),
  candidateCommit: z.string(), validationId: z.string(), reportHash: z.string(), createdAt: z.string(),
});
export const IntegrationDeliverySchema = z.object({
  integrationId: z.string(), expectedTargetCommit: z.string().nullable(), candidateCommit: z.string(), targetRef: IntegrationTargetRefSchema,
  receiptRef: z.string(), checkoutPaths: z.array(z.string()), appliedAt: z.string().nullable(), snapshotId: z.string().nullable(),
});
export type IntegrationDelivery = z.infer<typeof IntegrationDeliverySchema>;
export const IntegrationRecordSchema = z.object({
  id: z.string(), taskId: z.string(), status: IntegrationStatusSchema, sourceCommit: z.string(), sourceRunId: z.string().nullable(), sourceQaRunId: z.string(),
  targetRef: IntegrationTargetRefSchema, ciCommand: CiCommandSchema, timeoutMs: z.number().int().positive(), rootCommit: z.string(),
  executionInput: ExecutionInputSchema, specificationKey: z.string(), graphKey: z.string(),
  dependencyVersions: z.array(z.object({ taskId: z.string(), sourceCommit: z.string() })),
  build: IntegrationBuildSchema.nullable(), candidate: IntegrationCandidateSchema.nullable(), validation: IntegrationValidationSchema.nullable(),
  approval: IntegrationApprovalSchema.nullable(), delivery: IntegrationDeliverySchema.nullable(),
  failure: z.object({ reason: z.string(), details: z.record(z.unknown()) }).nullable(), createdAt: z.string(), updatedAt: z.string(),
});
export type IntegrationRecord = z.infer<typeof IntegrationRecordSchema>;

export const IntegrationPrerequisitesOutputSchema = z.object({
  blockers: z.array(z.object({ taskId: z.string(), reason: z.string() })),
  versions: z.array(z.object({ taskId: z.string(), sourceCommit: z.string(), deliveredCommit: z.string(), integrationId: z.string() })),
});
export type IntegrationPrerequisitesOutput = z.infer<typeof IntegrationPrerequisitesOutputSchema>;

export const WorkflowStatusOutputSchema = z.object({
  integrations: z.array(IntegrationRecordSchema).optional(),
  automation: z.array(TaskAutomationStatusSchema).optional(),
  diagnostics: z.array(DiagnosticRecordSchema),
  dependencyBlockers: z.array(TaskDependencyCheckOutputSchema),
  storage: StorageStatusSchema,
  daemon: DaemonStatusOutputSchema,
  scheduler: SchedulerStateOutputSchema,
  scoreboard: ResourceScoreboardSnapshotSchema,
  queue: z.array(IssueQueueItemSchema),
  activeRuns: z.array(AgentRunRecordSchema),
  completionBuffer: z.array(CompletionBufferEntrySchema),
  taskCounts: z.record(z.string(), z.number().int().nonnegative()),
});
export type WorkflowStatusOutput = z.infer<typeof WorkflowStatusOutputSchema>;

// Measurements are reconstructed from durable events/results; missing usage is unknown, not zero.
export const TokenUsageSchema = z.object({ input: z.number().int().nonnegative(), output: z.number().int().nonnegative() });
export const ResourceUsageSampleSchema = z.object({ worktrees: z.number().int().nonnegative(), artifactBytes: z.number().int().nonnegative().optional() }).strict();
export type ResourceUsageSample = z.infer<typeof ResourceUsageSampleSchema>;
export const WorkflowMetricsInputSchema = z.object({ taskId: z.string().min(1).optional() }).strict();
export type WorkflowMetricsInput = z.infer<typeof WorkflowMetricsInputSchema>;
export const WorkflowMetricsOutputSchema = z.object({
  version: z.literal(1), asOf: z.string(), taskId: z.string().nullable(),
  totals: z.object({ runs: z.number(), completed: z.number(), failed: z.number(), cancelled: z.number(), timedOut: z.number(),
    inputTokens: z.number().nullable(), outputTokens: z.number().nullable(), usageReportedRuns: z.number(), usageMissingRuns: z.number(),
    reportedCostUsd: z.number().nullable(), costReportedRuns: z.number(), costMissingRuns: z.number(),
    artifactsCreated: z.number(), artifactsReused: z.number(), artifactsInvalidated: z.number(), repreparations: z.number(), resultInvalidations: z.number() }),
  peaks: z.object({ trackedRuns: z.number(), sampledWorktrees: z.number().nullable(), sampledArtifactBytes: z.number().nullable(), resourceSamples: z.number(), resourceScope: z.literal("repository") }),
  tasks: z.array(z.object({ taskId: z.string(), status: TaskStatusSchema, stateMs: z.record(z.string(), z.number()), deliveredMs: z.number().nullable(), timingIncomplete: z.boolean() })),
  runs: z.array(z.object({ id: z.string(), taskId: z.string(), role: AgentRoleSchema, status: AgentRunStatusSchema, queueMs: z.number().nullable(), executionMs: z.number().nullable(), tokenUsage: TokenUsageSchema.nullable(), costUsd: z.number().nullable() })),
  integrations: z.array(z.object({ id: z.string(), taskId: z.string(), status: z.string(), stageMs: z.record(z.string(), z.number()), deliveredMs: z.number().nullable() })),
});
export type WorkflowMetricsOutput = z.infer<typeof WorkflowMetricsOutputSchema>;

// --- RCU Snapshots, Artifacts & Read Sets (Phase 2) ---

export const SnapshotManifestSchema = z.object({
  files: RepositoryHashesSchema.default({}),
  contractHashes: RepositoryHashesSchema.default({}),
  metadata: z.record(z.unknown()).optional(),
});
export type SnapshotManifest = z.infer<typeof SnapshotManifestSchema>;
export type SnapshotManifestInput = z.input<typeof SnapshotManifestSchema>;

export const SnapshotRecordSchema = z.object({
  kind: z.enum(["repository", "task_result", "dependency_input", "merge_candidate"]).default("repository"),
  id: z.string(),
  gitCommit: z.string(),
  manifest: SnapshotManifestSchema,
  refCount: z.number().int().nonnegative(),
  gcEligible: z.boolean(),
  createdAt: z.string(),
});
export type SnapshotRecord = z.infer<typeof SnapshotRecordSchema>;
/** Scalar reference bookkeeping does not need to deserialize the repository file table. */
export const SnapshotReferenceSchema = SnapshotRecordSchema.omit({ manifest: true });
export type SnapshotReference = z.infer<typeof SnapshotReferenceSchema>;

export const SnapshotCreateInputSchema = z.object({
  kind: z.enum(["repository", "task_result", "dependency_input", "merge_candidate"]).default("repository"),
  gitCommit: z.string().min(1),
  files: RepositoryHashesSchema.default({}),
  contractHashes: RepositoryHashesSchema.default({}),
  metadata: z.record(z.unknown()).optional(),
});
export type SnapshotCreateInput = z.input<typeof SnapshotCreateInputSchema>;

export const SnapshotGetInputSchema = z.object({
  snapshotId: z.string().min(1),
});
export type SnapshotGetInput = z.infer<typeof SnapshotGetInputSchema>;

export const SnapshotListInputSchema = z.object({
  limit: z.number().int().min(1).max(200).default(20),
});
export type SnapshotListInput = z.input<typeof SnapshotListInputSchema>;

export const ArtifactRecordSchema = z.object({
  logicalKey: z.string().optional(),
  version: z.number().int().positive().optional(),
  validatedSnapshotId: z.string().nullable().optional(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  id: z.string(),
  taskId: z.string(),
  kind: ArtifactKindSchema,
  snapshotId: z.string().nullable(),
  contentPath: z.string(),
  status: ArtifactStatusSchema,
  createdAt: z.string(),
});
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

export const ArtifactRegisterInputSchema = z.object({
  contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  taskId: z.string().min(1),
  kind: ArtifactKindSchema,
  snapshotId: z.string().min(1).nullable().optional(),
  contentPath: z.string().min(1),
  status: ArtifactStatusSchema.default("VALID"),
});
export type ArtifactRegisterInput = z.input<typeof ArtifactRegisterInputSchema>;

export const ArtifactListInputSchema = z.object({
  taskId: z.string().min(1).optional(),
  snapshotId: z.string().min(1).optional(),
  kind: ArtifactKindSchema.optional(),
  limit: z.number().int().min(1).max(500).default(100),
});
export type ArtifactListInput = z.input<typeof ArtifactListInputSchema>;

export const ReadSetImportanceSchema = z.enum(["critical", "medium", "low"]);
export type ReadSetImportance = z.infer<typeof ReadSetImportanceSchema>;

export const ReadSetEntryInputSchema = z.object({
  resourceKind: z.enum(["file", "directory", "contract"]).optional(),
  resourceUri: RepositoryPathSchema,
  resourceHash: z.string().min(1).optional(),
  importance: ReadSetImportanceSchema.default("medium"),
  readPolicy: ReadPolicySchema.default("eager"),
  artifactId: z.string().min(1).nullable().optional(),
}).superRefine((read, ctx) => {
  if (read.resourceUri === "." && read.resourceKind !== "directory") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["resourceUri"], message: "Only directory inputs may name the repository root" });
  if (read.readPolicy === "deferred" && read.resourceKind && read.resourceKind !== "file") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["readPolicy"], message: "Deferred refresh supports file resources only" });
});
export type ReadSetEntryInput = z.input<typeof ReadSetEntryInputSchema>;

export const ReadSetRecordSchema = z.object({
  resourceKind: z.enum(["file", "directory", "contract"]).optional(),
  id: z.string(),
  taskId: z.string(),
  artifactId: z.string().nullable(),
  snapshotId: z.string(),
  resourceUri: z.string(),
  resourceHash: z.string(),
  importance: ReadSetImportanceSchema,
  readPolicy: ReadPolicySchema,
  createdAt: z.string(),
});
export type ReadSetRecord = z.infer<typeof ReadSetRecordSchema>;

export const PreparedManifestArtifactSchema = z.object({
  logicalKey: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/).optional(),
  read_set: z.array(ReadSetEntryInputSchema).optional(),
  dependsOn: z.array(z.string().min(1)).optional(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  kind: ArtifactKindSchema,
  contentPath: z.string().min(1),
});

export const PreparedManifestSchema = z.object({
  mode: z.enum(["full", "patch"]).optional(),
  expectedHeads: z.record(z.string(), z.string().min(1)).optional(),
  snapshotId: z.string().min(1).optional(),
  artifacts: z.array(PreparedManifestArtifactSchema).default([]),
  read_set: z.array(ReadSetEntryInputSchema).default([]),
  watched_boundaries: z.array(RepositoryPathSchema).default([]),
  deferred_resources: z.array(RepositoryFileSchema).default([]),
  assumptions: z.array(z.string().min(1)).default([]),
});
export type PreparedManifest = z.infer<typeof PreparedManifestSchema>;
export type PreparedManifestInput = z.input<typeof PreparedManifestSchema>;

/** Actual Worker reports must identify their input and explicitly declare both arrays. */
export const PreparationReportSchema = PreparedManifestSchema.extend({
  snapshotId: z.string().min(1),
  artifacts: z.array(PreparedManifestArtifactSchema),
  read_set: z.array(ReadSetEntryInputSchema),
});

export const TaskPreparationRecordSchema = z.object({
  specificationKey: z.string().nullable().optional(),
  reprepare: z.object({ targetSnapshotId: z.string(), invalidKeys: z.array(z.string()), expectedHeads: z.record(z.string(), z.string()) }).nullable().optional(),
  taskId: z.string(),
  baseSnapshotId: z.string(),
  validatedSnapshotId: z.string().nullable().default(null),
  manifest: PreparedManifestSchema,
  watchedBoundaries: z.array(z.string()),
  deferredResources: z.array(z.string()),
  assumptions: z.array(z.string()),
  updatedAt: z.string(),
});
export type TaskPreparationRecord = z.infer<typeof TaskPreparationRecordSchema>;

/** Immutable inputs handed to a Coding Worker after validation. Hashes are SHA-256 for artifacts, Git blob hashes for resources. */
export const ActionInputManifestSchema = z.object({
  version: z.literal(1), taskId: z.string(), runId: z.string(),
  snapshotId: z.string(), gitCommit: z.string(), preparationSnapshotId: z.string(),
  artifacts: z.array(z.object({ id: z.string(), logicalKey: z.string().optional(), version: z.number().int().positive().optional(), kind: ArtifactKindSchema, contentPath: z.string(), contentHash: z.string().regex(/^[a-f0-9]{64}$/) })),
  assumptions: z.array(z.string()),
  deferredResources: z.array(z.object({ resourceUri: z.string(), resourceHash: z.string().nullable(), contentPath: z.string().nullable() })),
});
export type ActionInputManifest = z.infer<typeof ActionInputManifestSchema>;

export const ReprepareInputManifestSchema = z.object({
  version: z.literal(1), taskId: z.string(), runId: z.string(), targetSnapshotId: z.string(),
  invalidKeys: z.array(z.string()), expectedHeads: z.record(z.string(), z.string()),
  executionInput: ExecutionInputSchema,
  retainedArtifacts: z.array(z.object({ id: z.string(), logicalKey: z.string(), version: z.number().int().positive(),
    snapshotId: z.string(), contentPath: z.string(), contentHash: z.string().regex(/^[a-f0-9]{64}$/), dependsOn: z.array(z.string()) })),
});
export type ReprepareInputManifest = z.infer<typeof ReprepareInputManifestSchema>;

export const TaskPrepareInputSchema = z.object({
  idempotencyKey: z.string().min(1).max(200).optional(),
  taskId: z.string().min(1),
  adapter: z.string().min(1).default("mock"),
  instructions: z.string().default(""),
  timeoutMs: z.number().int().min(1000).max(3_600_000).default(300_000),
  snapshotId: z.string().min(1).optional(),
  createWorktree: z.boolean().default(true),
});
export type TaskPrepareInput = z.input<typeof TaskPrepareInputSchema>;

export const TaskValidateInputSchema = z.object({
  taskId: z.string().min(1),
  targetSnapshotId: z.string().min(1).optional(),
});
export type TaskValidateInput = z.input<typeof TaskValidateInputSchema>;

export const TaskValidationOutputSchema = z.object({
  invalidatedArtifactKeys: z.array(z.string()).optional(),
  reusedArtifactKeys: z.array(z.string()).optional(),
  taskId: z.string(),
  valid: z.boolean(),
  baseSnapshotId: z.string(),
  targetSnapshotId: z.string(),
  previousStatus: TaskStatusSchema,
  nextStatus: TaskStatusSchema,
  changedFiles: z.array(z.string()),
  invalidatedReadSets: z.array(z.string()),
  boundaryViolations: z.array(z.string()),
  deferredRefreshed: z.array(z.string()),
  reasons: z.array(z.string()),
});
export type TaskValidationOutput = z.infer<typeof TaskValidationOutputSchema>;

// Durable intent recorded before external result capture, then applied atomically in Core.
export const RunFinalizationSchema = z.object({
  runId: z.string().min(1),
  status: z.enum(["COMPLETED", "FAILED", "TIMEOUT", "CANCELLED"]),
  summary: z.string(),
  reason: z.string().optional(),
  exitCode: z.number().int().nullable().optional(),
  outputCommit: z.string().nullable().optional(),
  resultJson: z.record(z.unknown()).optional(),
  capturePending: z.boolean().default(false),
  requireQaForDependencies: z.boolean().default(false),
  snapshot: SnapshotCreateInputSchema.optional(),
  preparation: z.object({ baseSnapshotId: z.string(), manifest: PreparationReportSchema }).optional(),
  qa: z.object({ qaRunId: z.string(), verdict: QAVerdictSchema, summary: z.string(), reportPath: z.string().nullable().optional(), report: QAReportSchema.optional() }).optional(),
  integration: z.object({ integrationId: z.string(), validationId: z.string(), candidateKey: z.string(), report: QAReportSchema }).optional(),
});
export type RunFinalization = z.infer<typeof RunFinalizationSchema>;
export type RunFinalizationInput = z.input<typeof RunFinalizationSchema>;
