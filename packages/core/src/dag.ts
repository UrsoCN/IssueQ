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

  // Reverse topological unions avoid revisiting every descendant for every ancestor.
  // Cap the bitset allocation at 64 MiB; the traversal fallback also handles cycles.
  const nodes = [...allNodes];
  const words = Math.ceil(nodes.length / 32);
  const index = new Map(nodes.map((node, i) => [node, i]));
  const parents = new Map<string, Set<string>>();
  const remaining = new Map(nodes.map((node) => [node, reverseAdj.get(node)?.size ?? 0]));
  for (const [parent, children] of reverseAdj) for (const child of children) {
    if (!parents.has(child)) parents.set(child, new Set());
    parents.get(child)!.add(parent);
  }
  const order = nodes.filter((node) => remaining.get(node) === 0);
  for (let i = 0; i < order.length; i++) for (const parent of parents.get(order[i]!) ?? []) {
    remaining.set(parent, remaining.get(parent)! - 1);
    if (remaining.get(parent) === 0) order.push(parent);
  }
  const counts = new Map<string, number>();
  if (order.length === nodes.length && nodes.length * words * 4 <= 64 * 1024 * 1024) {
    const bits = new Uint32Array(nodes.length * words);
    for (const node of order) {
      const offset = index.get(node)! * words;
      for (const child of reverseAdj.get(node) ?? []) {
        const childIndex = index.get(child)!;
        const childOffset = childIndex * words;
        bits[offset + (childIndex >>> 5)]! |= 1 << (childIndex & 31);
        for (let w = 0; w < words; w++) bits[offset + w]! |= bits[childOffset + w]!;
      }
      let count = 0;
      for (let w = 0; w < words; w++) {
        let value = bits[offset + w]!;
        value -= (value >>> 1) & 0x55555555;
        value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
        count += (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
      }
      counts.set(node, count);
    }
    return counts;
  }
  for (const node of allNodes) {
    const visited = new Set<string>();
    const queue = [...(reverseAdj.get(node) ?? [])];
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]!;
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

const fanoutCache = new WeakMap<IssueQDatabase, { revision: string; counts: Map<string, Map<string, number>> }>();

export class DependencyChecker {
  private batch?: Map<string, Array<TaskDependencyRow & { upstream_status: TaskStatus }>>;
  private availableArtifacts?: Set<string>;
  private readonly hasResultValidityColumn: boolean;
  private invalidResults = new Set<string>();

  private refreshResultValidity(): void {
    this.invalidResults = this.hasResultValidityColumn ? new Set((this.db.prepare("SELECT id FROM tasks WHERE result_valid = 0").all() as Array<{ id: string }>).map(row => row.id)) : new Set();
  }

  private loadCurrentArtifacts(): Set<string> {
    const graph = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'artifact_heads'").get();
    const rows = this.db.prepare(`SELECT DISTINCT a.task_id, a.kind FROM artifacts a
      JOIN tasks t ON t.id = a.task_id JOIN snapshots s ON s.id = a.snapshot_id
      LEFT JOIN task_preparations p ON p.task_id = a.task_id
      WHERE a.status = 'VALID' AND (
        (a.snapshot_id = p.base_snapshot_id AND p.validated_snapshot_id IS NOT NULL ${graph ? "AND a.logical_key IS NULL" : ""})
        ${graph ? "OR (EXISTS (SELECT 1 FROM artifact_heads h WHERE h.artifact_id = a.id) AND a.validated_snapshot_id = p.validated_snapshot_id)" : ""}
        OR (s.kind = 'task_result' AND s.git_commit = t.head_commit ${graph ? "AND a.logical_key IS NULL" : ""})
      )`).all() as Array<{ task_id: string; kind: string }>;
    return new Set(rows.filter(row => !this.invalidResults.has(row.task_id)).map(row => JSON.stringify([row.task_id, row.kind])));
  }

  /** One consistent status snapshot for one synchronous scheduling pass. */
  prepareBatch(): this {
    this.refreshResultValidity();
    this.batch = new Map();
    const rows = this.db.prepare(`SELECT d.*, t.status AS upstream_status FROM task_dependencies d
      JOIN tasks t ON t.id = d.depends_on_task_id ORDER BY d.created_at ASC`).all() as Array<TaskDependencyRow & { upstream_status: TaskStatus }>;
    for (const row of rows) {
      const key = JSON.stringify([row.task_id, row.dep_stage]);
      if (!this.batch.has(key)) this.batch.set(key, []);
      this.batch.get(key)!.push(row);
    }
    this.availableArtifacts = rows.some(row => row.required_artifact_type) ? this.loadCurrentArtifacts() : new Set();
    return this;
  }
  constructor(
    private readonly db: IssueQDatabase,
    private readonly options: DependencyCheckerOptions = {},
  ) {
    this.hasResultValidityColumn = (db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).some(column => column.name === "result_valid");
    this.refreshResultValidity();
  }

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
    if (!this.batch) this.refreshResultValidity();
    const rows = this.batch?.get(JSON.stringify([taskId, stage])) ?? (this.batch ? [] : this.db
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
    >);

    const dependencies: TaskDependencyRecord[] = [];
    const blockingTaskIds: string[] = [];
    const blockingReasons: TaskDependencyCheckOutput["blockingReasons"] = [];
    const availableArtifacts = this.availableArtifacts ?? (rows.some(row => row.required_artifact_type) ? this.loadCurrentArtifacts() : new Set<string>());

    for (const row of rows) {
      dependencies.push(rowToDependency(row));
      if (this.invalidResults.has(row.depends_on_task_id)) {
        blockingTaskIds.push(row.depends_on_task_id);
        blockingReasons.push({ taskId: row.depends_on_task_id, reason: "upstream_result_stale", requiredArtifactType: row.required_artifact_type });
      } else if (!isStatusSatisfyingStage(row.upstream_status, stage, this.options)) {
        blockingTaskIds.push(row.depends_on_task_id);
        blockingReasons.push({ taskId: row.depends_on_task_id, reason: "upstream_status", requiredArtifactType: row.required_artifact_type });
      } else if (row.required_artifact_type && !availableArtifacts.has(JSON.stringify([row.depends_on_task_id, row.required_artifact_type]))) {
        blockingTaskIds.push(row.depends_on_task_id);
        blockingReasons.push({ taskId: row.depends_on_task_id, reason: "required_artifact_unavailable", requiredArtifactType: row.required_artifact_type });
      }
    }

    return {
      taskId,
      stage,
      satisfied: blockingTaskIds.length === 0,
      blockingTaskIds,
      blockingReasons,
      dependencies,
    };
  }

  areActionDependenciesMet(taskId: string): boolean {
    return this.checkTask(taskId, "action").satisfied;
  }

  getDownstreamFanoutCounts(stage?: DependencyStage): Map<string, number> {
    const revision = JSON.stringify([
      this.db.pragma("data_version", { simple: true }),
      this.db.prepare(`SELECT MAX(seq) AS seq FROM events WHERE type = 'TASK_DEPENDENCY_ADDED'`).get(),
      this.db.prepare(`SELECT MAX(seq) AS seq FROM events WHERE type = 'TASK_DEPENDENCY_REMOVED'`).get(),
    ]);
    let cache = fanoutCache.get(this.db);
    if (!cache || cache.revision !== revision) {
      cache = { revision, counts: new Map() };
      fanoutCache.set(this.db, cache);
    }
    const key = stage ?? "all";
    const cached = cache.counts.get(key);
    if (cached) return cached;
    const edges = this.listTaskDependencies(undefined, stage);
    const counts = computeDownstreamFanout(edges);
    cache.counts.set(key, counts);
    return counts;
  }
}
