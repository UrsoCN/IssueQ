import type {
  DependencyStage,
  TaskDependencyCheckOutput,
  TaskDependencyRecord,
  TaskStatus,
} from "@issueq/protocol";
import type { IssueQDatabase } from "./db.js";

/**
 * Upstream task statuses that satisfy each dependency stage.
 *
 * - `action` (default Phase 1 mode): coding run produced a committed result
 *   (`QA_PENDING`) or progressed further (`QA_PASSED`, `INTEGRATING`, `DONE`).
 * - `action` (strict QA mode): upstream must have passed QA (`QA_PASSED`,
 *   `INTEGRATING`, `DONE`).
 * - `prep`: upstream has at least completed preparation (`PREPARED`) or moved
 *   into execution/completion.
 * - `integration`: upstream must be fully integrated (`DONE`).
 */
export const ACTION_SATISFIED_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "QA_PENDING",
  "QA_PASSED",
  "INTEGRATING",
  "DONE",
]);

export const ACTION_SATISFIED_STRICT_QA_STATUSES: ReadonlySet<TaskStatus> =
  new Set(["QA_PASSED", "INTEGRATING", "DONE"]);

export const PREP_SATISFIED_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "PREPARED",
  "WAITING_DEPENDENCY",
  "VALIDATING",
  "ACTION_READY",
  "EXECUTING",
  "QA_PENDING",
  "QA_PASSED",
  "INTEGRATING",
  "DONE",
]);

export const INTEGRATION_SATISFIED_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "DONE",
]);

export interface DependencyEdge {
  taskId: string;
  dependsOnTaskId: string;
  depStage: DependencyStage;
}

export interface DependencyCheckerOptions {
  requireQaForDependencies?: boolean;
}

interface TaskDependencyRow {
  task_id: string;
  depends_on_task_id: string;
  dep_stage: DependencyStage;
  required_artifact_type: string | null;
  created_at: string;
}

export function isStatusSatisfyingStage(
  upstreamStatus: TaskStatus,
  stage: DependencyStage,
  options: DependencyCheckerOptions = {},
): boolean {
  switch (stage) {
    case "prep":
      return PREP_SATISFIED_STATUSES.has(upstreamStatus);
    case "action":
      return options.requireQaForDependencies
        ? ACTION_SATISFIED_STRICT_QA_STATUSES.has(upstreamStatus)
        : ACTION_SATISFIED_STATUSES.has(upstreamStatus);
    case "integration":
      return INTEGRATION_SATISFIED_STATUSES.has(upstreamStatus);
  }
}

/**
 * Checks whether there is a directed dependency path from `fromTaskId` to `targetTaskId`
 * following edges `u -> v` ("u depends on v").
 */
export function hasDependencyPath(
  edges: readonly DependencyEdge[],
  fromTaskId: string,
  targetTaskId: string,
): boolean {
  if (fromTaskId === targetTaskId) return true;

  const adj = new Map<string, string[]>();
  for (const edge of edges) {
    let list = adj.get(edge.taskId);
    if (!list) {
      list = [];
      adj.set(edge.taskId, list);
    }
    list.push(edge.dependsOnTaskId);
  }

  const visited = new Set<string>([fromTaskId]);
  const queue: string[] = [fromTaskId];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = adj.get(current);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (next === targetTaskId) {
        return true;
      }
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return false;
}

/**
 * Adding edge `taskId depends on dependsOnTaskId` introduces a cycle iff
 * `taskId === dependsOnTaskId` or `dependsOnTaskId` already transitively
 * depends on `taskId`.
 */
export function wouldCreateCycle(
  edges: readonly DependencyEdge[],
  taskId: string,
  dependsOnTaskId: string,
): boolean {
  if (taskId === dependsOnTaskId) return true;
  return hasDependencyPath(edges, dependsOnTaskId, taskId);
}

/**
 * Computes the number of unique transitive downstream tasks blocked by each task.
 * A task with high downstream fanout unlocks more work once completed.
 */
export function computeDownstreamFanout(
  edges: readonly DependencyEdge[],
): Map<string, number> {
  // Reverse adjacency: upstream -> direct downstream tasks
  const reverseAdj = new Map<string, Set<string>>();
  const allNodes = new Set<string>();

  for (const edge of edges) {
    allNodes.add(edge.taskId);
    allNodes.add(edge.dependsOnTaskId);
    let downstream = reverseAdj.get(edge.dependsOnTaskId);
    if (!downstream) {
      downstream = new Set();
      reverseAdj.set(edge.dependsOnTaskId, downstream);
    }
    downstream.add(edge.taskId);
  }

  const counts = new Map<string, number>();
  for (const node of allNodes) {
    const visited = new Set<string>();
    const queue = [...(reverseAdj.get(node) ?? [])];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current) || current === node) continue;
      visited.add(current);
      const nextSet = reverseAdj.get(current);
      if (nextSet) {
        for (const next of nextSet) {
          if (!visited.has(next)) {
            queue.push(next);
          }
        }
      }
    }
    counts.set(node, visited.size);
  }

  return counts;
}

function rowToDependency(row: TaskDependencyRow): TaskDependencyRecord {
  return {
    taskId: row.task_id,
    dependsOnTaskId: row.depends_on_task_id,
    depStage: row.dep_stage,
    requiredArtifactType: row.required_artifact_type,
    createdAt: row.created_at,
  };
}

export class DependencyChecker {
  constructor(
    private readonly db: IssueQDatabase,
    private readonly options: DependencyCheckerOptions = {},
  ) {}

  listAllEdges(): TaskDependencyRecord[] {
    const rows = this.db
      .prepare(
        `SELECT task_id, depends_on_task_id, dep_stage, required_artifact_type, created_at
         FROM task_dependencies
         ORDER BY created_at ASC`,
      )
      .all() as TaskDependencyRow[];
    return rows.map(rowToDependency);
  }

  listTaskDependencies(
    taskId?: string,
    depStage?: DependencyStage,
  ): TaskDependencyRecord[] {
    if (taskId && depStage) {
      const rows = this.db
        .prepare(
          `SELECT task_id, depends_on_task_id, dep_stage, required_artifact_type, created_at
           FROM task_dependencies
           WHERE task_id = ? AND dep_stage = ?
           ORDER BY created_at ASC`,
        )
        .all(taskId, depStage) as TaskDependencyRow[];
      return rows.map(rowToDependency);
    }
    if (taskId) {
      const rows = this.db
        .prepare(
          `SELECT task_id, depends_on_task_id, dep_stage, required_artifact_type, created_at
           FROM task_dependencies
           WHERE task_id = ?
           ORDER BY created_at ASC`,
        )
        .all(taskId) as TaskDependencyRow[];
      return rows.map(rowToDependency);
    }
    if (depStage) {
      const rows = this.db
        .prepare(
          `SELECT task_id, depends_on_task_id, dep_stage, required_artifact_type, created_at
           FROM task_dependencies
           WHERE dep_stage = ?
           ORDER BY created_at ASC`,
        )
        .all(depStage) as TaskDependencyRow[];
      return rows.map(rowToDependency);
    }
    return this.listAllEdges();
  }

  detectCycle(taskId: string, dependsOnTaskId: string): boolean {
    const edges = this.listAllEdges();
    return wouldCreateCycle(edges, taskId, dependsOnTaskId);
  }

  checkTask(
    taskId: string,
    stage: DependencyStage = "action",
  ): TaskDependencyCheckOutput {
    const rows = this.db
      .prepare(
        `SELECT d.task_id, d.depends_on_task_id, d.dep_stage, d.required_artifact_type, d.created_at,
                t.status AS upstream_status
         FROM task_dependencies d
         JOIN tasks t ON t.id = d.depends_on_task_id
         WHERE d.task_id = ? AND d.dep_stage = ?
         ORDER BY d.created_at ASC`,
      )
      .all(taskId, stage) as Array<
      TaskDependencyRow & { upstream_status: TaskStatus }
    >;

    const dependencies: TaskDependencyRecord[] = [];
    const blockingTaskIds: string[] = [];

    for (const row of rows) {
      dependencies.push(rowToDependency(row));
      if (!isStatusSatisfyingStage(row.upstream_status, stage, this.options)) {
        blockingTaskIds.push(row.depends_on_task_id);
      }
    }

    return {
      taskId,
      stage,
      satisfied: blockingTaskIds.length === 0,
      blockingTaskIds,
      dependencies,
    };
  }

  areActionDependenciesMet(taskId: string): boolean {
    return this.checkTask(taskId, "action").satisfied;
  }

  getDownstreamFanoutCounts(stage?: DependencyStage): Map<string, number> {
    const edges = this.listTaskDependencies(undefined, stage);
    return computeDownstreamFanout(edges);
  }
}
