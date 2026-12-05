import { z } from "zod";

export const TaskStatusSchema = z.enum([
  "BACKLOG",
  "READY",
  "PREPARING",
  "PREPARED",
  "WAITING_DEPENDENCY",
  "VALIDATING",
  "REPREPARING",
  "ACTION_READY",
  "EXECUTING",
  "QA_PENDING",
  "QA_PASSED",
  "QA_FAILED",
  "REPAIRING",
  "INTEGRATING",
  "DONE",
  "BLOCKED",
  "CANCELLED",
  "SPECULATIVE_DISCARDED",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const AgentRunStatusSchema = z.enum([
  "CREATED",
  "STARTING",
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "TIMEOUT",
]);
export type AgentRunStatus = z.infer<typeof AgentRunStatusSchema>;

export const QARunStatusSchema = z.enum([
  "QUEUED",
  "RUNNING",
  "PASSED",
  "FAILED",
  "INCONCLUSIVE",
  "STALE",
]);
export type QARunStatus = z.infer<typeof QARunStatusSchema>;

export const AgentRoleSchema = z.enum([
  "planner",
  "prep",
  "coding",
  "qa",
  "repair",
  "integrator",
]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const DependencyStageSchema = z.enum(["prep", "action", "integration"]);
export type DependencyStage = z.infer<typeof DependencyStageSchema>;

export const ReadPolicySchema = z.enum(["eager", "selective", "deferred"]);
export type ReadPolicy = z.infer<typeof ReadPolicySchema>;

export const ArtifactKindSchema = z.enum([
  "analysis",
  "plan",
  "contract",
  "draft",
  "qa_report",
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ArtifactStatusSchema = z.enum([
  "VALID",
  "NEEDS_VALIDATION",
  "INVALID",
  "DISCARDED",
]);
export type ArtifactStatus = z.infer<typeof ArtifactStatusSchema>;

export const ErrorCodeSchema = z.enum([
  "INVALID_INPUT",
  "NOT_FOUND",
  "NOT_INITIALIZED",
  "ALREADY_EXISTS",
  "INVALID_STATE_TRANSITION",
  "DEPENDENCY_UNSATISFIED",
  "CYCLIC_DEPENDENCY",
  "DAEMON_UNAVAILABLE",
  "GIT_ERROR",
  "ADAPTER_ERROR",
  "RESOURCE_LIMIT",
  "TIMEOUT",
  "INTERNAL_ERROR",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ERROR_EXIT_CODE: Record<ErrorCode, number> = {
  INVALID_INPUT: 2,
  NOT_FOUND: 4,
  NOT_INITIALIZED: 4,
  ALREADY_EXISTS: 3,
  INVALID_STATE_TRANSITION: 3,
  DEPENDENCY_UNSATISFIED: 3,
  CYCLIC_DEPENDENCY: 3,
  DAEMON_UNAVAILABLE: 5,
  GIT_ERROR: 1,
  ADAPTER_ERROR: 1,
  RESOURCE_LIMIT: 3,
  TIMEOUT: 1,
  INTERNAL_ERROR: 1,
};

export const EventTypeSchema = z.enum([
  "WORKFLOW_INITIALIZED",
  "TASK_CREATED",
  "TASK_UPDATED",
  "TASK_AUTOMATION_UPDATED",
  "TASK_RESULT_INVALIDATED",
  "TASK_RESULT_REDO_REQUESTED",
  "TASK_STATE_CHANGED",
  "TASK_DEPENDENCY_ADDED",
  "TASK_DEPENDENCY_REMOVED",
  "SCHEDULER_DISPATCHED",
  "RUN_CREATED",
  "RUN_INPUT_BOUND",
  "RUN_STARTED",
  "RUN_COMPLETED",
  "RUN_FAILED",
  "RUN_CANCELLED",
  "RUN_TIMEOUT",
  "QA_SCHEDULED",
  "QA_STARTED",
  "QA_PASSED",
  "QA_FAILED",
  "QA_INCONCLUSIVE",
  "QA_STALE",
  "QA_RESULT_RECORDED",
  "COMPLETION_RECORDED",
  "SNAPSHOT_PUBLISHED",
  "SNAPSHOT_RELEASED",
  "SNAPSHOT_PINNED",
  "ARTIFACT_REGISTERED",
  "PREPARATION_COMPLETED",
  "VALIDATION_PASSED",
  "VALIDATION_FAILED",
  "RUNTIME_DIAGNOSTIC",
  "RESOURCE_USAGE_SAMPLED",
  "RUN_USAGE_REPORTED",
  "SPECULATION_POLICY_DECIDED",
  "INTEGRATION_REQUESTED",
  "INTEGRATION_BUILD_STARTED",
  "INTEGRATION_CANDIDATE_PUBLISHED",
  "INTEGRATION_VALIDATED",
  "INTEGRATION_APPROVED",
  "INTEGRATION_FAILED",
  "INTEGRATION_DELIVERY_STAGED",
  "INTEGRATION_DELIVERED",
]);
export type EventType = z.infer<typeof EventTypeSchema>;
