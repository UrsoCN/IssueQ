import crypto from "node:crypto";
import type { ExecutionInput } from "@issueq/protocol";
import type { IssueQDatabase } from "./db.js";
import { hasDatabaseTable } from "./schema-cache.js";

interface ExecutionTask { id: string; head_commit: string | null; result_valid?: number; title: string; description: string; acceptance_criteria_json: string }
type ActionEdge = { task_id: string; depends_on_task_id: string; required_artifact_type: string | null; order: number };
type ArtifactVersion = NonNullable<ExecutionInput["artifactVersions"]>[number];
/** One synchronous pass only: never cache graph contents across ticks or connections. */
export interface ExecutionInputIndex {
  tasks: Map<string, ExecutionTask>;
  outgoing: Map<string, ActionEdge[]>;
  reverse: Map<string, string[]>;
  artifacts: Map<string, Array<ArtifactVersion & { order: number }>>;
  artifactStatuses: Map<string, string>;
  specificationKeys: Map<string, string>;
}

export function loadExecutionInputIndex(db: IssueQDatabase, rows?: readonly ExecutionTask[]): ExecutionInputIndex {
  const tasks = new Map((rows ?? db.prepare("SELECT * FROM tasks").all() as ExecutionTask[]).map(task => [task.id, task]));
  const outgoing = new Map<string, ActionEdge[]>(); const reverse = new Map<string, string[]>();
  const edges = db.prepare("SELECT task_id, depends_on_task_id, required_artifact_type FROM task_dependencies WHERE dep_stage = 'action' ORDER BY task_id, depends_on_task_id").all() as Omit<ActionEdge, "order">[];
  edges.forEach((edge, order) => {
    const adjacent = outgoing.get(edge.task_id) ?? []; adjacent.push({ ...edge, order }); outgoing.set(edge.task_id, adjacent);
    const downstream = reverse.get(edge.depends_on_task_id) ?? []; downstream.push(edge.task_id); reverse.set(edge.depends_on_task_id, downstream);
  });
  const artifacts: ExecutionInputIndex["artifacts"] = new Map(); const artifactStatuses = new Map<string, string>();
  if (hasDatabaseTable(db, "artifact_heads")) {
    const heads = db.prepare(`SELECT a.task_id AS taskId, h.logical_key AS logicalKey, a.id, a.content_hash AS contentHash, a.status
      FROM artifact_heads h JOIN artifacts a ON a.id = h.artifact_id ORDER BY h.task_id, h.logical_key`).all() as Array<ArtifactVersion & { status: string }>;
    heads.forEach(({ status, ...head }, order) => {
      const versions = artifacts.get(head.taskId) ?? []; versions.push({ ...head, order }); artifacts.set(head.taskId, versions);
      artifactStatuses.set(head.id, status);
    });
  }
  const specificationKeys = new Map<string, string>();
  return { tasks, outgoing, reverse, artifacts, artifactStatuses, specificationKeys };
}

/** Capture graph topology as well as commits; removing an edge changes the input too. */
export function captureExecutionInput(db: IssueQDatabase, taskId: string, rootCommit: string | null, index = loadExecutionInputIndex(db)): ExecutionInput {
  const { tasks, outgoing } = index;
  const visited = new Set<string>();
  const dependencies: ExecutionInput["dependencies"] = [];
  const stack = [{ id: taskId, expanded: false }];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.expanded) {
      const task = tasks.get(node.id);
      if (node.id !== taskId && task?.head_commit) dependencies.push({ taskId: node.id, commit: task.head_commit, resultValid: task.result_valid !== 0 });
      continue;
    }
    if (visited.has(node.id)) continue;
    visited.add(node.id);
    stack.push({ id: node.id, expanded: true });
    const adjacent = outgoing.get(node.id) ?? [];
    for (let index = adjacent.length - 1; index >= 0; index--) stack.push({ id: adjacent[index]!.depends_on_task_id, expanded: false });
  }
  const actionEdges = [...visited].flatMap(id => outgoing.get(id) ?? []).sort((a, b) => a.order - b.order)
    .map(edge => ({ taskId: edge.task_id, dependsOnTaskId: edge.depends_on_task_id, requiredArtifactType: edge.required_artifact_type }));
  const artifactVersions = [...visited].flatMap(id => index.artifacts.get(id) ?? []).sort((a, b) => a.order - b.order).map(({ order: _order, ...version }) => version);
  // Keep released legacy keys byte-for-byte stable when no graph versions are involved.
  const graphInput = artifactVersions.length ? { artifactVersions } : {};
  const inputKey = crypto.createHash("sha256").update(JSON.stringify({ rootCommit, dependencies, actionEdges, ...graphInput })).digest("hex");
  return { taskId, rootCommit, dependencies, actionEdges, ...graphInput, inputKey };
}
