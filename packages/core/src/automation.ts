import type { TaskRecord, WorkflowConfig } from "@issueq/protocol";

export function automationBudgetBlocker(task: TaskRecord, config: WorkflowConfig): string | null {
  if (task.status === "QA_FAILED" && config.autoRepair && (task.automation?.repairAttempts ?? 0) >= config.maxRepairAttempts) return "repair_budget_exhausted";
  if (task.status === "QA_PENDING" && config.autoQa && (task.automation?.qaInfraRetries ?? 0) > config.maxQaInfraRetries) return "qa_infrastructure_budget_exhausted";
  return null;
}

export function automaticTaskEligible(task: TaskRecord, config: WorkflowConfig, nowMs: number): boolean {
  if (!task.headCommit || task.result?.valid === false || task.automation?.paused || automationBudgetBlocker(task, config)) return false;
  if (task.automation?.nextAttemptAt && Date.parse(task.automation.nextAttemptAt) > nowMs) return false;
  return (task.status === "QA_PENDING" && config.autoQa) || (task.status === "QA_FAILED" && config.autoRepair);
}

export function workflowRetryAt(config: WorkflowConfig, attempt: number, nowMs = Date.now()): string {
  const delay = Math.min(config.maxBackoffMs, config.retryBackoffMs * 2 ** Math.min(30, Math.max(0, attempt - 1)));
  return new Date(nowMs + delay).toISOString();
}
