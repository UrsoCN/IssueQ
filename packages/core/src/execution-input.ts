import crypto from "node:crypto";
import type { ExecutionInput } from "@issueq/protocol";
import type { IssueQDatabase } from "./db.js";

/** Capture graph topology as well as commits; removing an edge changes the input too. */
export function captureExecutionInput(db: IssueQDatabase, taskId: string, rootCommit: string | null): ExecutionInput {
  const rows = db.prepare("SELECT * FROM tasks").all() as Array<{ id: string; head_commit: string | null; result_valid?: number }>;
  const tasks = new Map(rows.map(task => [task.id, task]));
  const edges = db.prepare("SELECT task_id, depends_on_task_id, required_artifact_type FROM task_dependencies WHERE dep_stage = 'action' ORDER BY task_id, depends_on_task_id").all() as Array<{ task_id: string; depends_on_task_id: string; required_artifact_type: string | null }>;
  const outgoing = new Map<string, typeof edges>();
  for (const edge of edges) {
    if (!outgoing.has(edge.task_id)) outgoing.set(edge.task_id, []);
    outgoing.get(edge.task_id)!.push(edge);
  }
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
  const actionEdges = edges.filter(edge => visited.has(edge.task_id)).map(edge => ({ taskId: edge.task_id, dependsOnTaskId: edge.depends_on_task_id, requiredArtifactType: edge.required_artifact_type }));
  const artifactVersions: NonNullable<ExecutionInput["artifactVersions"]> = [];
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'artifact_heads'").get()) {
    const heads = db.prepare(`SELECT a.task_id AS taskId, h.logical_key AS logicalKey, a.id, a.content_hash AS contentHash
      FROM artifact_heads h JOIN artifacts a ON a.id = h.artifact_id ORDER BY h.task_id, h.logical_key`).all() as typeof artifactVersions;
    artifactVersions.push(...heads.filter(head => visited.has(head.taskId)));
  }
  // Keep released legacy keys byte-for-byte stable when no graph versions are involved.
  const graphInput = artifactVersions.length ? { artifactVersions } : {};
  const inputKey = crypto.createHash("sha256").update(JSON.stringify({ rootCommit, dependencies, actionEdges, ...graphInput })).digest("hex");
  return { taskId, rootCommit, dependencies, actionEdges, ...graphInput, inputKey };
}
