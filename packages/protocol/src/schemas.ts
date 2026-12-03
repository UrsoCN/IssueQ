import { z } from "zod";
import {
  AgentRoleSchema,
  AgentRunStatusSchema,
  EventTypeSchema,
  QARunStatusSchema,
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

export const TaskRecordSchema = z.object({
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
export type TaskCreateInput = z.infer<typeof TaskCreateInputSchema>;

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

// --- Agent Runs ---

export const AgentRunRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  role: AgentRoleSchema,
  adapter: z.string(),
  status: AgentRunStatusSchema,
  worktreePath: z.string().nullable(),
  baseCommit: z.string().nullable(),
  outputCommit: z.string().nullable(),
  pid: z.number().int().nullable(),
  exitCode: z.number().int().nullable(),
  logPath: z.string().nullable(),
  summary: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentRunRecord = z.infer<typeof AgentRunRecordSchema>;

export const RunSpawnInputSchema = z.object({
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

// --- QA Runs ---

export const QARunRecordSchema = z.object({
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

export const QaSubmitInputSchema = z.object({
  taskId: z.string().min(1),
  targetCommit: z.string().min(1).optional(),
  adapter: z.string().min(1).default("mock"),
  instructions: z.string().default(""),
});
export type QaSubmitInput = z.infer<typeof QaSubmitInputSchema>;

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
