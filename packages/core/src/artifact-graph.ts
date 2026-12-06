import crypto from "node:crypto";
import {
  IssueQError, PreparedManifestSchema,
  type ArtifactRecord, type PreparedManifest, type PreparedManifestInput,
  type SnapshotRecord, type TaskPreparationRecord,
} from "@issueq/protocol";
import type { IssueQService } from "./service.js";
import { hasDatabaseTable } from "./schema-cache.js";
import { diffSnapshotFiles, SnapshotValidator, snapshotResourceHash, type ValidationDecision } from "./validator.js";

type Declaration = { artifact: PreparedManifest["artifacts"][number]; globals: Omit<PreparedManifest, "artifacts"> };

function sameHeads(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = Object.keys(left).sort();
  return keys.length === Object.keys(right).length && keys.every(key => left[key] === right[key]);
}

/** Immutable version bindings; only the head alias and validation state may move. */
export class ArtifactGraphStore {
  constructor(private readonly service: IssueQService) {}

  getHeads(taskId: string): Record<string, ArtifactRecord> {
    if (!hasDatabaseTable(this.service.db, "artifact_heads")) return {};
    const rows = this.service.db.prepare("SELECT artifact_id FROM artifact_heads WHERE task_id = ? ORDER BY logical_key").all(taskId) as Array<{ artifact_id: string }>;
    return Object.fromEntries(rows.map(row => { const artifact = this.getVersion(row.artifact_id); return [artifact.logicalKey!, artifact]; }));
  }

  getVersion(id: string): ArtifactRecord {
    const row = this.service.db.prepare(`SELECT id, task_id AS taskId, kind, snapshot_id AS snapshotId,
      content_path AS contentPath, content_hash AS contentHash, status, created_at AS createdAt,
      logical_key AS logicalKey, version, validated_snapshot_id AS validatedSnapshotId FROM artifacts WHERE id = ?`).get(id) as ArtifactRecord | undefined;
    if (!row) throw new IssueQError("NOT_FOUND", `Artifact version not found: ${id}`);
    return row;
  }

  getDependencies(id: string): string[] {
    return (this.service.db.prepare("SELECT depends_on_artifact_id AS id FROM artifact_dependencies WHERE artifact_id = ? ORDER BY depends_on_artifact_id").all(id) as Array<{ id: string }>).map(row => row.id);
  }

  private declaration(id: string): Declaration {
    const row = this.service.db.prepare("SELECT declaration_json FROM artifacts WHERE id = ?").get(id) as { declaration_json: string };
    return JSON.parse(row.declaration_json) as Declaration;
  }

  private bindings(heads: Record<string, ArtifactRecord>): Record<string, string> {
    return Object.fromEntries(Object.entries(heads).map(([key, value]) => [key, value.id]));
  }

  /** Detect cycles in the logical CURRENT graph, not only within the incoming batch. */
  private assertAcyclic(replaced: Set<string>, additions: Map<string, string[]>, replacements: Map<string, string>): void {
    const heads = this.service.db.prepare("SELECT artifact_id FROM artifact_heads").all() as Array<{ artifact_id: string }>;
    const graph = new Map<string, string[]>();
    for (const { artifact_id: id } of heads) if (!replaced.has(id)) graph.set(id, this.getDependencies(id).map(dependency => replacements.get(dependency) ?? dependency));
    for (const [id, dependencies] of additions) graph.set(id, dependencies);
    const indegree = new Map<string, number>();
    const consumers = new Map<string, string[]>();
    for (const [id, deps] of graph) {
      indegree.set(id, deps.filter(dep => graph.has(dep)).length);
      for (const dep of deps) {
        if (!consumers.has(dep)) consumers.set(dep, []);
        consumers.get(dep)!.push(id);
      }
    }
    const queue = [...indegree].filter(([, count]) => count === 0).map(([id]) => id);
    for (let index = 0; index < queue.length; index++) {
      for (const id of consumers.get(queue[index]!) ?? []) {
        const remaining = indegree.get(id)! - 1;
        indegree.set(id, remaining);
        if (remaining === 0) queue.push(id);
      }
    }
    if (queue.length !== graph.size) throw new IssueQError("CYCLIC_DEPENDENCY", "Artifact graph contains a cycle");
  }

  record(taskId: string, snapshotId: string, raw: PreparedManifestInput) {
    const manifest = PreparedManifestSchema.parse(raw);
    const { service } = this;
    return service.db.transaction(() => {
      service.getTask(taskId);
      const snapshot = service.getSnapshot(snapshotId);
      if (manifest.snapshotId && manifest.snapshotId !== snapshotId) throw new IssueQError("INVALID_INPUT", "Artifact manifest Snapshot does not match its input");
      const previous = this.getHeads(taskId);
      const preparation = service.getTaskPreparation(taskId);
      const patch = manifest.mode === "patch";
      const keys = manifest.artifacts.map(artifact => artifact.logicalKey);
      if (keys.some(key => !key) || new Set(keys).size !== keys.length) throw new IssueQError("INVALID_INPUT", "Artifact logical keys must be present and unique");
      if (patch) {
        const context = preparation?.reprepare;
        if (!manifest.expectedHeads || !sameHeads(manifest.expectedHeads, this.bindings(previous)) || !context || !sameHeads(context.expectedHeads, manifest.expectedHeads)) {
          throw new IssueQError("INVALID_INPUT", "Patch heads no longer match the current preparation");
        }
        if (snapshotId !== context.targetSnapshotId || keys.length !== context.invalidKeys.length || context.invalidKeys.some(key => !keys.includes(key))) {
          throw new IssueQError("INVALID_INPUT", "Patch must replace exactly the invalid subgraph on its planned Snapshot");
        }
        // Revalidate retained versions and external bindings before accepting a late report.
        const checked = this.evaluate(taskId, snapshot);
        if (JSON.stringify(checked.invalidatedArtifactKeys) !== JSON.stringify(context.invalidKeys)) throw new IssueQError("INVALID_INPUT", "Patch invalid subgraph changed while preparing");
      }
      const ids = new Map(manifest.artifacts.map(artifact => [artifact.logicalKey!, `ART-${crypto.randomBytes(8).toString("hex")}`]));
      const replaced = new Set(Object.entries(previous).filter(([key]) => !patch || ids.has(key)).map(([, art]) => art.id));
      const edges = new Map<string, string[]>();
      for (const artifact of manifest.artifacts) {
        const dependencies = new Set<string>();
        for (const dependency of artifact.dependsOn ?? []) {
          const local = ids.get(dependency) ?? (patch ? previous[dependency]?.id : undefined);
          const id = local ?? dependency;
          if (!ids.has(dependency)) {
            const version = this.getVersion(id);
            const head = this.getHeads(version.taskId)[version.logicalKey!];
            if (replaced.has(id) || head?.id !== id || version.status !== "VALID") throw new IssueQError("INVALID_INPUT", `Artifact dependency is not a current valid version: ${dependency}`);
          }
          dependencies.add(id);
        }
        edges.set(ids.get(artifact.logicalKey!)!, [...dependencies]);
      }
      const replacements = new Map(Object.entries(previous).filter(([key]) => ids.has(key)).map(([key, art]) => [art.id, ids.get(key)!]));
      this.assertAcyclic(replaced, edges, replacements);
      if (!patch) {
        service.db.prepare("UPDATE artifacts SET status = 'DISCARDED' WHERE task_id = ? AND status != 'DISCARDED'").run(taskId);
        service.db.prepare("DELETE FROM artifact_heads WHERE task_id = ?").run(taskId);
      }
      const now = new Date().toISOString();
      const { artifacts: _artifacts, ...globals } = manifest;
      for (const artifact of manifest.artifacts) {
        const key = artifact.logicalKey!;
        const version = (service.db.prepare("SELECT COALESCE(MAX(version), 0) + 1 AS version FROM artifacts WHERE task_id = ? AND logical_key = ?").get(taskId, key) as { version: number }).version;
        const id = ids.get(key)!;
        if (patch) service.db.prepare("UPDATE artifacts SET status = 'DISCARDED' WHERE id = ?").run(previous[key]!.id);
        service.db.prepare(`INSERT INTO artifacts(id, task_id, kind, snapshot_id, content_path, content_hash, status, created_at, logical_key, version, declaration_json)
          VALUES (?, ?, ?, ?, ?, ?, 'NEEDS_VALIDATION', ?, ?, ?, ?)`).run(id, taskId, artifact.kind, snapshotId, artifact.contentPath, artifact.contentHash ?? null, now, key, version, JSON.stringify({ artifact, globals }));
        service.db.prepare(`INSERT INTO artifact_heads(task_id, logical_key, artifact_id) VALUES (?, ?, ?)
          ON CONFLICT(task_id, logical_key) DO UPDATE SET artifact_id = excluded.artifact_id`).run(taskId, key, id);
        for (const read of [...manifest.read_set, ...(artifact.read_set ?? [])]) {
          if (read.artifactId && read.artifactId !== id) throw new IssueQError("INVALID_INPUT", "Graph Read Sets must belong to their declared Artifact; use inline read_set");
          const hash = snapshotResourceHash(snapshot, read.resourceUri, read.resourceKind);
          if (read.resourceHash !== undefined && read.resourceHash !== hash) throw new IssueQError("INVALID_INPUT", `Read Set does not match Snapshot: ${read.resourceUri}`);
          service.db.prepare(`INSERT INTO read_sets(id, task_id, artifact_id, snapshot_id, resource_uri, resource_hash, importance, read_policy, created_at, resource_kind)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(`RS-${crypto.randomBytes(8).toString("hex")}`, taskId, id, snapshotId, read.resourceUri, hash, read.importance, read.readPolicy, now, read.resourceKind ?? "file");
        }
        service.events.append({ type: "ARTIFACT_REGISTERED", entityType: "artifact", entityId: id, payload: { taskId, logicalKey: key, version, snapshotId, dependsOn: edges.get(id) } });
      }
      for (const [id, dependencies] of edges) for (const dependency of dependencies) service.db.prepare("INSERT INTO artifact_dependencies VALUES (?, ?)").run(id, dependency);
      const heads = this.getHeads(taskId);
      const declarations = Object.values(heads).map(artifact => this.declaration(artifact.id));
      const combined = { ...manifest, mode: "full" as const, expectedHeads: undefined, snapshotId, artifacts: declarations.map(declaration => declaration.artifact),
        watched_boundaries: [...new Set(declarations.flatMap(declaration => declaration.globals.watched_boundaries))].sort(),
        deferred_resources: [...new Set(declarations.flatMap(declaration => declaration.globals.deferred_resources))].sort(),
        assumptions: [...new Set(declarations.flatMap(declaration => declaration.globals.assumptions))] };
      service.db.prepare(`INSERT INTO task_preparations(task_id, base_snapshot_id, manifest_json, watched_boundaries_json, deferred_resources_json, assumptions_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET base_snapshot_id = excluded.base_snapshot_id,
        manifest_json = excluded.manifest_json, watched_boundaries_json = excluded.watched_boundaries_json,
        deferred_resources_json = excluded.deferred_resources_json, assumptions_json = excluded.assumptions_json,
        updated_at = excluded.updated_at, validated_snapshot_id = NULL, reprepare_json = NULL`).run(taskId, snapshotId, JSON.stringify(combined), JSON.stringify(combined.watched_boundaries), JSON.stringify(combined.deferred_resources), JSON.stringify(combined.assumptions), now);
      this.invalidateConsumers(replaced);
      if (replaced.size) service.invalidateArtifactInputs(taskId, "artifact_versions_replaced");
      service.events.append({ type: "PREPARATION_COMPLETED", entityType: "task", entityId: taskId, payload: { taskId, baseSnapshotId: snapshotId, artifactCount: ids.size, reusedArtifactCount: Object.keys(heads).length - ids.size, mode: manifest.mode ?? "full" } });
      return { preparation: service.getTaskPreparation(taskId)!, artifacts: Object.values(this.getHeads(taskId)), readSets: service.listReadSets(taskId) };
    })();
  }

  clear(taskId: string): void {
    const ids = new Set(Object.values(this.getHeads(taskId)).map(artifact => artifact.id));
    this.service.db.prepare("DELETE FROM artifact_heads WHERE task_id = ?").run(taskId);
    this.invalidateConsumers(ids);
    if (ids.size) this.service.invalidateArtifactInputs(taskId, "artifact_versions_removed");
  }

  private invalidateConsumers(replaced: Set<string>): void {
    const pending = [...replaced];
    const affected = new Set<string>();
    const visited = new Set(pending);
    for (let index = 0; index < pending.length; index++) {
      const rows = this.service.db.prepare(`SELECT a.id, a.task_id FROM artifact_dependencies d JOIN artifact_heads h ON h.artifact_id = d.artifact_id
        JOIN artifacts a ON a.id = h.artifact_id WHERE d.depends_on_artifact_id = ?`).all(pending[index]) as Array<{ id: string; task_id: string }>;
      for (const row of rows) {
        if (visited.has(row.id)) continue;
        visited.add(row.id); pending.push(row.id); affected.add(row.task_id);
        this.service.db.prepare("UPDATE artifacts SET status = 'INVALID', validated_snapshot_id = NULL WHERE id = ?").run(row.id);
      }
    }
    for (const taskId of affected) {
      this.service.invalidateArtifactInputs(taskId, "artifact_dependency_replaced");
      const task = this.service.getTask(taskId);
      const prep = this.service.getTaskPreparation(taskId);
      if (!prep) continue;
      if (["PREPARED", "WAITING_DEPENDENCY", "ACTION_READY", "VALIDATING"].includes(task.status)) this.service.validateTaskPreparation(taskId, prep.validatedSnapshotId ?? prep.baseSnapshotId);
      else if (["PREPARING", "REPREPARING"].includes(task.status)) this.validate(taskId, this.service.getSnapshot(prep.reprepare?.targetSnapshotId ?? prep.baseSnapshotId));
    }
  }

  evaluate(taskId: string, target: SnapshotRecord): ValidationDecision {
    const heads = this.getHeads(taskId);
    const prep = this.service.getTaskPreparation(taskId)!;
    const reads = this.service.listReadSets(taskId);
    const bad = new Set<string>();
    const merged = { changedFiles: new Set<string>(), invalidatedReadSets: new Set<string>(), boundaryViolations: new Set<string>(), deferredRefreshed: new Set<string>(), reasons: new Set<string>() };
    const byId = new Map(Object.values(heads).map(artifact => [artifact.id, artifact]));
    for (const artifact of Object.values(heads)) {
      const base = this.service.getSnapshot(artifact.snapshotId!);
      const declaration = this.declaration(artifact.id);
      const decision = SnapshotValidator.validate({ baseSnapshot: base, targetSnapshot: target, readSets: reads.filter(read => read.artifactId === artifact.id),
        preparation: { ...prep, watchedBoundaries: declaration.globals.watched_boundaries, deferredResources: declaration.globals.deferred_resources } });
      const unknown = declaration.artifact.read_set === undefined || declaration.artifact.dependsOn === undefined;
      if (unknown && (decision.changedFiles.length || diffSnapshotFiles(base.manifest.contractHashes, target.manifest.contractHashes).length)) {
        decision.valid = false; decision.reasons.push(`artifact_inputs_undeclared:${artifact.logicalKey}`);
      }
      if (!decision.valid || artifact.status === "INVALID" || artifact.status === "DISCARDED") bad.add(artifact.id);
      for (const key of Object.keys(merged) as Array<keyof typeof merged>) for (const value of decision[key]) merged[key].add(value);
      for (const dependency of this.getDependencies(artifact.id)) {
        if (byId.has(dependency)) continue;
        const version = this.getVersion(dependency);
        if (version.status !== "VALID" || this.getHeads(version.taskId)[version.logicalKey!]?.id !== dependency) {
          bad.add(artifact.id); merged.reasons.add(`artifact_dependency_stale:${artifact.logicalKey}:${dependency}`);
        }
      }
    }
    const consumers = new Map<string, string[]>();
    for (const artifact of Object.values(heads)) for (const dependency of this.getDependencies(artifact.id)) {
      if (!consumers.has(dependency)) consumers.set(dependency, []);
      consumers.get(dependency)!.push(artifact.id);
    }
    const queue = [...bad];
    for (let index = 0; index < queue.length; index++) for (const consumer of consumers.get(queue[index]!) ?? []) {
      if (!bad.has(consumer)) { bad.add(consumer); queue.push(consumer); }
    }
    return { valid: bad.size === 0, ...Object.fromEntries(Object.entries(merged).map(([key, values]) => [key, [...values].sort()])) as Omit<ValidationDecision, "valid">,
      invalidatedArtifactKeys: Object.values(heads).filter(artifact => bad.has(artifact.id)).map(artifact => artifact.logicalKey!).sort(),
      reusedArtifactKeys: Object.values(heads).filter(artifact => !bad.has(artifact.id)).map(artifact => artifact.logicalKey!).sort() };
  }

  validate(taskId: string, target: SnapshotRecord): ValidationDecision {
    return this.service.db.transaction(() => {
    const decision = this.evaluate(taskId, target);
    const heads = this.getHeads(taskId);
    const newlyInvalid = new Set<string>();
    for (const artifact of Object.values(heads)) {
      const invalid = decision.invalidatedArtifactKeys!.includes(artifact.logicalKey!);
      if (invalid && artifact.status !== "INVALID") newlyInvalid.add(artifact.id);
      this.service.db.prepare("UPDATE artifacts SET status = ?, validated_snapshot_id = ? WHERE id = ?").run(invalid ? "INVALID" : "VALID", invalid ? null : target.id, artifact.id);
    }
    const context: TaskPreparationRecord["reprepare"] = decision.valid ? null : { targetSnapshotId: target.id, invalidKeys: decision.invalidatedArtifactKeys!, expectedHeads: this.bindings(heads) };
    this.service.db.prepare("UPDATE task_preparations SET validated_snapshot_id = ?, reprepare_json = ? WHERE task_id = ?").run(decision.valid ? target.id : null, context ? JSON.stringify(context) : null, taskId);
    this.invalidateConsumers(newlyInvalid);
    return decision;
    })();
  }

  /** A changed task contract invalidates every artifact, not just a file-based subgraph. */
  invalidateSpecification(taskId: string): string[] {
    const heads = this.getHeads(taskId); const invalid = new Set(Object.values(heads).filter(artifact => artifact.status !== "INVALID").map(artifact => artifact.id));
    for (const artifact of Object.values(heads)) this.service.db.prepare("UPDATE artifacts SET status = 'INVALID', validated_snapshot_id = NULL WHERE id = ?").run(artifact.id);
    this.invalidateConsumers(invalid);
    return Object.keys(heads).sort();
  }
}
