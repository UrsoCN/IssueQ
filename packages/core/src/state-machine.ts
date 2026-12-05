import {
  IssueQError,
  type AgentRunStatus,
  type QARunStatus,
  type TaskStatus,
} from "@issueq/protocol";

const TERMINAL_TASK_STATES = new Set<TaskStatus>([
  "DONE",
  "CANCELLED",
  "SPECULATIVE_DISCARDED",
]);

const TERMINAL_AGENT_RUN_STATES = new Set<AgentRunStatus>([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "TIMEOUT",
]);

const TERMINAL_QA_RUN_STATES = new Set<QARunStatus>([
  "PASSED",
  "FAILED",
  "INCONCLUSIVE",
  "STALE",
]);

export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  BACKLOG: ["READY", "PREPARING", "BLOCKED", "CANCELLED"],
  READY: ["PREPARING", "ACTION_READY", "BLOCKED", "CANCELLED"],
  PREPARING: ["PREPARED", "BLOCKED", "CANCELLED", "SPECULATIVE_DISCARDED"],
  PREPARED: [
    "WAITING_DEPENDENCY",
    "VALIDATING",
    "ACTION_READY",
    "BLOCKED",
    "CANCELLED",
    "SPECULATIVE_DISCARDED",
  ],
  WAITING_DEPENDENCY: [
    "VALIDATING",
    "BLOCKED",
    "CANCELLED",
    "SPECULATIVE_DISCARDED",
  ],
  VALIDATING: [
    "ACTION_READY",
    "REPREPARING",
    "BLOCKED",
    "CANCELLED",
    "SPECULATIVE_DISCARDED",
  ],
  REPREPARING: ["PREPARED", "BLOCKED", "CANCELLED", "SPECULATIVE_DISCARDED"],
  ACTION_READY: ["VALIDATING", "EXECUTING", "BLOCKED", "CANCELLED"],
  EXECUTING: ["QA_PENDING", "ACTION_READY", "BLOCKED", "CANCELLED"],
  QA_PENDING: ["QA_PASSED", "QA_FAILED", "BLOCKED", "CANCELLED"],
  QA_PASSED: ["INTEGRATING", "DONE", "BLOCKED", "CANCELLED"],
  QA_FAILED: ["REPAIRING", "BLOCKED", "CANCELLED"],
  REPAIRING: ["QA_PENDING", "QA_FAILED", "BLOCKED", "CANCELLED"],
  INTEGRATING: ["DONE", "QA_FAILED", "BLOCKED", "CANCELLED"],
  BLOCKED: ["READY", "ACTION_READY", "QA_PENDING", "QA_FAILED", "CANCELLED"],
  DONE: [],
  CANCELLED: [],
  SPECULATIVE_DISCARDED: [],
};

export const AGENT_RUN_TRANSITIONS: Record<
  AgentRunStatus,
  readonly AgentRunStatus[]
> = {
  CREATED: ["STARTING", "CANCELLED", "FAILED"],
  STARTING: ["RUNNING", "FAILED", "CANCELLED", "TIMEOUT"],
  RUNNING: ["COMPLETED", "FAILED", "CANCELLED", "TIMEOUT"],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
  TIMEOUT: [],
};

export const QA_RUN_TRANSITIONS: Record<QARunStatus, readonly QARunStatus[]> = {
  QUEUED: ["RUNNING", "STALE", "INCONCLUSIVE"],
  RUNNING: ["PASSED", "FAILED", "INCONCLUSIVE", "STALE"],
  PASSED: ["STALE"],
  FAILED: ["STALE"],
  INCONCLUSIVE: ["STALE"],
  STALE: [],
};

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATES.has(status);
}

export function isTerminalAgentRunStatus(status: AgentRunStatus): boolean {
  return TERMINAL_AGENT_RUN_STATES.has(status);
}

export function isTerminalQARunStatus(status: QARunStatus): boolean {
  return TERMINAL_QA_RUN_STATES.has(status);
}

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  if (from === to) return true;
  return TASK_TRANSITIONS[from].includes(to);
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) {
    throw new IssueQError(
      "INVALID_STATE_TRANSITION",
      `Illegal task state transition: ${from} -> ${to}`,
      { from, to },
    );
  }
}

export function canTransitionAgentRun(
  from: AgentRunStatus,
  to: AgentRunStatus,
): boolean {
  if (from === to) return true;
  return AGENT_RUN_TRANSITIONS[from].includes(to);
}

export function assertAgentRunTransition(
  from: AgentRunStatus,
  to: AgentRunStatus,
): void {
  if (!canTransitionAgentRun(from, to)) {
    throw new IssueQError(
      "INVALID_STATE_TRANSITION",
      `Illegal agent run state transition: ${from} -> ${to}`,
      { from, to },
    );
  }
}

export function canTransitionQARun(
  from: QARunStatus,
  to: QARunStatus,
): boolean {
  if (from === to) return true;
  return QA_RUN_TRANSITIONS[from].includes(to);
}

export function assertQARunTransition(
  from: QARunStatus,
  to: QARunStatus,
): void {
  if (!canTransitionQARun(from, to)) {
    throw new IssueQError(
      "INVALID_STATE_TRANSITION",
      `Illegal QA run state transition: ${from} -> ${to}`,
      { from, to },
    );
  }
}
