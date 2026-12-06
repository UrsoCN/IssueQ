import crypto from "node:crypto";
import {
  ArtifactListInputSchema,
  ArtifactRegisterInputSchema,
  IssueQError,
  normalizeRepositoryPath,
  PreparedManifestSchema,
  SnapshotCreateInputSchema,
  SnapshotManifestSchema,
  type ArtifactKind,
  type ArtifactListInput,
  type ArtifactRecord,
  type ArtifactRegisterInput,
  type ArtifactStatus,
  type PreparedManifestInput,
  type ReadPolicy,
  type ReadSetImportance,
  type ReadSetRecord,
  type SnapshotCreateInput,
  type SnapshotRecord,
  type SnapshotReference,
  type TaskPreparationRecord,
} from "@issueq/protocol";
import type { IssueQDatabase } from "./db.js";
import type { EventStore } from "./event-store.js";
import { hasDatabaseTable } from "./schema-cache.js";
import { snapshotResourceHash } from "./validator.js";

interface SnapshotRow {
  kind: SnapshotRecord["kind"];
  id: string;
  git_commit: string;
  manifest_json: string;
  ref_count: number;
  gc_eligible: number;
  created_at: string;
}

interface ArtifactRow {
  logical_key?: string | null;
  version?: number | null;
  validated_snapshot_id?: string | null;
  content_hash: string | null;
  id: string;
  task_id: string;
  kind: ArtifactKind;
  snapshot_id: string | null;
  content_path: string;
  status: ArtifactStatus;
  created_at: string;
}

interface ReadSetRow {
  resource_kind?: ReadSetRecord["resourceKind"];
  id: string;
  task_id: string;
  artifact_id: string | null;
  snapshot_id: string;
  resource_uri: string;
  resource_hash: string;
  importance: ReadSetImportance;
  read_policy: ReadPolicy;
  created_at: string;
}

interface TaskPreparationRow {
  specification_key?: string | null;
  reprepare_json?: string | null;
  validated_snapshot_id: string | null;
  task_id: string;
  base_snapshot_id: string;
  manifest_json: string;
  watched_boundaries_json: string;
  deferred_resources_json: string;
  assumptions_json: string;
  updated_at: string;
}

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

function rowToSnapshot(row: SnapshotRow): SnapshotRecord {
  const parsedManifest = SnapshotManifestSchema.parse(
    JSON.parse(row.manifest_json) as unknown,
  );
  return {
    id: row.id,
    gitCommit: row.git_commit,
    kind: row.kind,
    manifest: parsedManifest,
    refCount: row.ref_count,
    gcEligible: row.gc_eligible === 1,
    createdAt: row.created_at,
  };
}

function rowToArtifact(row: ArtifactRow): ArtifactRecord {
  return {
    ...(row.logical_key ? { logicalKey: row.logical_key, version: row.version!, validatedSnapshotId: row.validated_snapshot_id ?? null } : {}),
    contentHash: row.content_hash,
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    snapshotId: row.snapshot_id,
    contentPath: row.content_path,
    status: row.status,
    createdAt: row.created_at,
  };
}

function rowToReadSet(row: ReadSetRow): ReadSetRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    artifactId: row.artifact_id,
    snapshotId: row.snapshot_id,
    resourceUri: normalizeRepositoryPath(row.resource_uri),
    resourceHash: row.resource_hash,
    ...(row.resource_kind && row.resource_kind !== "file" ? { resourceKind: row.resource_kind } : {}),
    importance: row.importance,
    readPolicy: row.read_policy,
    createdAt: row.created_at,
  };
}

function rowToTaskPreparation(row: TaskPreparationRow): TaskPreparationRecord {
  return {
    specificationKey: row.specification_key ?? null,
    ...(row.reprepare_json ? { reprepare: JSON.parse(row.reprepare_json) as TaskPreparationRecord["reprepare"] } : {}),
    taskId: row.task_id,
    baseSnapshotId: row.base_snapshot_id,
    validatedSnapshotId: row.validated_snapshot_id,
    manifest: PreparedManifestSchema.parse(
      JSON.parse(row.manifest_json) as unknown,
    ),
    watchedBoundaries: (JSON.parse(row.watched_boundaries_json) as string[]).map(normalizeRepositoryPath),
    deferredResources: (JSON.parse(row.deferred_resources_json) as string[]).map(normalizeRepositoryPath),
    assumptions: JSON.parse(row.assumptions_json) as string[],
    updatedAt: row.updated_at,
  };
}

/**
 * RCU-inspired Snapshot Manager:
 * - Writers publish new immutable snapshots without blocking or mutating older snapshots.
 * - Readers increment `ref_count` via `acquire` and decrement via `release`.
 * - Superseded snapshots become `gc_eligible = 1` only once their `ref_count` drops to 0.
 */
export class SnapshotManager {
  constructor(
    private readonly db: IssueQDatabase,
    private readonly events: EventStore,
  ) {}

  createSnapshot(rawInput: SnapshotCreateInput): SnapshotRecord {
    const input = SnapshotCreateInputSchema.parse(rawInput);

    const tx = this.db.transaction(() => {
      const id = makeId("SNAP");
      const now = new Date().toISOString();
      const manifest = {
        files: input.files,
        contractHashes: input.contractHashes,
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };

      this.db
        .prepare(
          `INSERT INTO snapshots (
             id, git_commit, manifest_json, ref_count, gc_eligible, created_at, kind
           ) VALUES (?, ?, ?, 0, 0, ?, ?)`,
        )
        .run(id, input.gitCommit, JSON.stringify(manifest), now, input.kind);

      // Older snapshots with zero active readers become eligible for GC;
      // snapshots with ref_count > 0 remain pinned for active readers (RCU semantics).
      this.db
        .prepare(
          `UPDATE snapshots
           SET gc_eligible = 1
           WHERE id != ? AND ref_count = 0 AND
             (kind != 'repository' OR id != (SELECT id FROM snapshots WHERE kind = 'repository' ORDER BY rowid DESC LIMIT 1))`,
        )
        .run(id);

      this.events.append({
        type: "SNAPSHOT_PUBLISHED",
        entityType: "snapshot",
        entityId: id,
        payload: {
          snapshotId: id,
          gitCommit: input.gitCommit,
          fileCount: Object.keys(manifest.files).length,
          contractCount: Object.keys(manifest.contractHashes).length,
        },
      });

      return { id, kind: input.kind, gitCommit: input.gitCommit, manifest, refCount: 0, gcEligible: false, createdAt: now };
    });

    return tx();
  }

  getSnapshot(snapshotId: string): SnapshotRecord {
    const row = this.db
      .prepare("SELECT * FROM snapshots WHERE id = ?")
      .get(snapshotId) as SnapshotRow | undefined;
    if (!row) {
      throw new IssueQError("NOT_FOUND", `Snapshot not found: ${snapshotId}`, {
        snapshotId,
      });
    }
    return rowToSnapshot(row);
  }

  getLatestSnapshot(): SnapshotRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM snapshots WHERE kind = 'repository' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as SnapshotRow | undefined;
    return row ? rowToSnapshot(row) : null;
  }

  listSnapshots(limit = 20): SnapshotRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM snapshots ORDER BY rowid DESC LIMIT ?")
      .all(limit) as SnapshotRow[];
    return rows.map(rowToSnapshot);
  }

  findInputSnapshot(taskId: string, inputKey: string): SnapshotRecord | null {
    const row = this.db.prepare(`SELECT * FROM snapshots WHERE kind = 'dependency_input'
      AND json_extract(manifest_json, '$.metadata.taskId') = ?
      AND json_extract(manifest_json, '$.metadata.inputKey') = ? ORDER BY rowid DESC LIMIT 1`)
      .get(taskId, inputKey) as SnapshotRow | undefined;
    return row ? rowToSnapshot(row) : null;
  }

  acquireSnapshot(snapshotId: string): SnapshotRecord {
    const tx = this.db.transaction(() => {
      this.acquireReference(snapshotId);
      return this.getSnapshot(snapshotId);
    });
    return tx();
  }

  releaseSnapshot(snapshotId: string): SnapshotRecord {
    return this.db.transaction(() => {
      this.releaseReference(snapshotId);
      return this.getSnapshot(snapshotId);
    })();
  }

  private getReference(snapshotId: string): SnapshotReference {
    const row = this.db.prepare("SELECT id, kind, git_commit, ref_count, gc_eligible, created_at FROM snapshots WHERE id = ?").get(snapshotId) as Omit<SnapshotRow, "manifest_json"> | undefined;
    if (!row) throw new IssueQError("NOT_FOUND", `Snapshot not found: ${snapshotId}`, { snapshotId });
    return { id: row.id, kind: row.kind, gitCommit: row.git_commit, refCount: row.ref_count, gcEligible: row.gc_eligible === 1, createdAt: row.created_at };
  }

  private acquireReference(snapshotId: string): void {
    const result = this.db.prepare("UPDATE snapshots SET ref_count = ref_count + 1, gc_eligible = 0 WHERE id = ?").run(snapshotId);
    if (!result.changes) throw new IssueQError("NOT_FOUND", `Snapshot not found: ${snapshotId}`, { snapshotId });
  }

  private releaseReference(snapshotId: string): void {
    const current = this.getReference(snapshotId);
    const livePins = (this.db.prepare("SELECT COUNT(*) AS count FROM snapshot_pins WHERE snapshot_id = ? AND released_at IS NULL").get(snapshotId) as { count: number }).count;
    const nextRefCount = Math.max(livePins, current.refCount - 1);
    const latest = this.db.prepare("SELECT id FROM snapshots WHERE kind = 'repository' ORDER BY rowid DESC LIMIT 1").get() as { id: string } | undefined;
    const gcEligible = nextRefCount === 0 && latest?.id !== snapshotId;
    this.db.prepare("UPDATE snapshots SET ref_count = ?, gc_eligible = ? WHERE id = ?").run(nextRefCount, gcEligible ? 1 : 0, snapshotId);
    this.events.append({ type: "SNAPSHOT_RELEASED", entityType: "snapshot", entityId: snapshotId,
      payload: { snapshotId, refCount: nextRefCount, gcEligible } });
  }

  // --- Artifacts & Read Sets ---

  pinSnapshot(snapshotId: string, runId: string): SnapshotRecord {
    return this.db.transaction(() => {
      this.pinSnapshotReference(snapshotId, runId);
      return this.getSnapshot(snapshotId);
    })();
  }

  pinSnapshotReference(snapshotId: string, runId: string): SnapshotReference {
    return this.db.transaction(() => {
      const pin = this.db.prepare("SELECT snapshot_id, released_at FROM snapshot_pins WHERE run_id = ?").get(runId) as { snapshot_id: string; released_at: string | null } | undefined;
      if (pin) {
        if (pin.snapshot_id !== snapshotId || pin.released_at) throw new IssueQError("INVALID_STATE_TRANSITION", "Run cannot change or reacquire its Snapshot pin", { runId, snapshotId });
        return this.getReference(snapshotId);
      }
      this.db.prepare("INSERT INTO snapshot_pins(run_id, snapshot_id, acquired_at) VALUES (?, ?, ?)").run(runId, snapshotId, new Date().toISOString());
      this.acquireReference(snapshotId);
      this.events.append({ type: "SNAPSHOT_PINNED", entityType: "agent_run", entityId: runId, payload: { runId, snapshotId } });
      return this.getReference(snapshotId);
    })();
  }

  releaseRunSnapshot(runId: string): boolean {
    return this.db.transaction(() => {
      const pin = this.db.prepare("SELECT snapshot_id FROM snapshot_pins WHERE run_id = ? AND released_at IS NULL").get(runId) as { snapshot_id: string } | undefined;
      if (!pin) return false;
      this.db.prepare("UPDATE snapshot_pins SET released_at = ? WHERE run_id = ? AND released_at IS NULL").run(new Date().toISOString(), runId);
      this.releaseReference(pin.snapshot_id);
      return true;
    })();
  }

  registerArtifact(rawInput: ArtifactRegisterInput): ArtifactRecord {
    const input = ArtifactRegisterInputSchema.parse(rawInput);

    const tx = this.db.transaction(() => {
      const taskExists = this.db
        .prepare("SELECT id FROM tasks WHERE id = ?")
        .get(input.taskId) as { id: string } | undefined;
      if (!taskExists) {
        throw new IssueQError("NOT_FOUND", `Task not found: ${input.taskId}`, {
          taskId: input.taskId,
        });
      }

      const snapshotId =
        input.snapshotId !== undefined
          ? input.snapshotId
          : (this.getLatestSnapshot()?.id ?? null);
      if (snapshotId) {
        this.getSnapshot(snapshotId);
      }

      const id = makeId("ART");
      const now = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO artifacts (
             id, task_id, kind, snapshot_id, content_path, status, created_at, content_hash
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.taskId,
          input.kind,
          snapshotId,
          input.contentPath,
          input.status,
          now,
          input.contentHash ?? null,
        );

      this.events.append({
        type: "ARTIFACT_REGISTERED",
        entityType: "artifact",
        entityId: id,
        payload: {
          artifactId: id,
          taskId: input.taskId,
          kind: input.kind,
          snapshotId,
          contentPath: input.contentPath,
          status: input.status,
        },
      });

      const row = this.db
        .prepare("SELECT * FROM artifacts WHERE id = ?")
        .get(id) as ArtifactRow;
      return rowToArtifact(row);
    });

    return tx();
  }

  listArtifacts(rawInput: ArtifactListInput = {}): ArtifactRecord[] {
    const input = ArtifactListInputSchema.parse(rawInput);
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (input.taskId) {
      clauses.push("task_id = ?");
      params.push(input.taskId);
    }
    if (input.snapshotId) {
      clauses.push("snapshot_id = ?");
      params.push(input.snapshotId);
    }
    if (input.kind) {
      clauses.push("kind = ?");
      params.push(input.kind);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(input.limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM artifacts ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params) as ArtifactRow[];
    return rows.map(rowToArtifact);
  }

  updateTaskArtifactsStatus(taskId: string, status: ArtifactStatus): number {
    const res = this.db
      .prepare("UPDATE artifacts SET status = ? WHERE task_id = ?")
      .run(status, taskId);
    return res.changes;
  }

  listPreparationArtifacts(taskId: string): ArtifactRecord[] {
    const graph = hasDatabaseTable(this.db, "artifact_heads");
    if (graph && this.db.prepare("SELECT 1 FROM artifact_heads WHERE task_id = ?").get(taskId)) {
      return (this.db.prepare(`SELECT a.* FROM artifacts a JOIN artifact_heads h ON h.artifact_id = a.id
        JOIN task_preparations p ON p.task_id = h.task_id
        WHERE h.task_id = ? AND a.status = 'VALID' AND a.validated_snapshot_id = p.validated_snapshot_id ORDER BY h.logical_key`).all(taskId) as ArtifactRow[]).map(rowToArtifact);
    }
    return (this.db.prepare(`SELECT a.* FROM artifacts a JOIN task_preparations p
      ON p.task_id = a.task_id AND p.base_snapshot_id = a.snapshot_id
      WHERE a.task_id = ? AND a.status = 'VALID' ORDER BY a.rowid`).all(taskId) as ArtifactRow[]).map(rowToArtifact);
  }

  recordPreparedManifest(
    taskId: string,
    baseSnapshotId: string,
    rawManifest: PreparedManifestInput,
  ): {
    preparation: TaskPreparationRecord;
    artifacts: ArtifactRecord[];
    readSets: ReadSetRecord[];
  } {
    const manifest = PreparedManifestSchema.parse(rawManifest);

    const tx = this.db.transaction(() => {
      const taskExists = this.db
        .prepare("SELECT id FROM tasks WHERE id = ?")
        .get(taskId) as { id: string } | undefined;
      if (!taskExists) {
        throw new IssueQError("NOT_FOUND", `Task not found: ${taskId}`, {
          taskId,
        });
      }

      const snapshot = this.getSnapshot(baseSnapshotId);
      const now = new Date().toISOString();

      // Mark previous preparation artifacts as DISCARDED when re-preparing
      this.db
        .prepare(
          `UPDATE artifacts
           SET status = 'DISCARDED'
           WHERE task_id = ? AND status != 'DISCARDED'`,
        )
        .run(taskId);

      // Register fresh artifacts from manifest
      const artifacts: ArtifactRecord[] = [];
      for (const art of manifest.artifacts) {
        const created = this.registerArtifact({
          taskId,
          kind: art.kind,
          snapshotId: baseSnapshotId,
          contentPath: art.contentPath,
          contentHash: art.contentHash,
          status: "NEEDS_VALIDATION",
        });
        artifacts.push(created);
      }

      // Replace task read_sets with fresh entries anchored to baseSnapshot
      this.db.prepare("DELETE FROM read_sets WHERE task_id = ? AND (artifact_id IS NULL OR artifact_id IN (SELECT id FROM artifacts WHERE logical_key IS NULL))").run(taskId);
      const readSets: ReadSetRecord[] = [];
      const defaultArtifactId = artifacts[0]?.id ?? null;

      for (const entry of manifest.read_set) {
        const rsId = makeId("RS");
        const resolvedHash =
          entry.resourceHash ??
          snapshotResourceHash(snapshot, entry.resourceUri, entry.resourceKind);
        const artifactId =
          entry.artifactId !== undefined ? entry.artifactId : defaultArtifactId;

        this.db
          .prepare(
            `INSERT INTO read_sets (
               id, task_id, artifact_id, snapshot_id, resource_uri, resource_hash,
               importance, read_policy, created_at, resource_kind
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            rsId,
            taskId,
            artifactId,
            baseSnapshotId,
            entry.resourceUri,
            resolvedHash,
            entry.importance,
            entry.readPolicy,
            now,
            entry.resourceKind ?? "file",
          );

        const row = this.db
          .prepare("SELECT * FROM read_sets WHERE id = ?")
          .get(rsId) as ReadSetRow;
        readSets.push(rowToReadSet(row));
      }

      const normalizedManifest = {
        ...manifest,
        snapshotId: baseSnapshotId,
      };

      this.db
        .prepare(
          `INSERT INTO task_preparations (
             task_id, base_snapshot_id, manifest_json,
             watched_boundaries_json, deferred_resources_json, assumptions_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             validated_snapshot_id = NULL,
             reprepare_json = NULL,
             base_snapshot_id = excluded.base_snapshot_id,
             manifest_json = excluded.manifest_json,
             watched_boundaries_json = excluded.watched_boundaries_json,
             deferred_resources_json = excluded.deferred_resources_json,
             assumptions_json = excluded.assumptions_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          taskId,
          baseSnapshotId,
          JSON.stringify(normalizedManifest),
          JSON.stringify(manifest.watched_boundaries),
          JSON.stringify(manifest.deferred_resources),
          JSON.stringify(manifest.assumptions),
          now,
        );

      this.events.append({
        type: "PREPARATION_COMPLETED",
        entityType: "task",
        entityId: taskId,
        payload: {
          taskId,
          baseSnapshotId,
          artifactCount: artifacts.length,
          readSetCount: readSets.length,
          watchedBoundariesCount: manifest.watched_boundaries.length,
          deferredResourcesCount: manifest.deferred_resources.length,
        },
      });

      const prepRow = this.db
        .prepare("SELECT * FROM task_preparations WHERE task_id = ?")
        .get(taskId) as TaskPreparationRow;

      return {
        preparation: rowToTaskPreparation(prepRow),
        artifacts,
        readSets,
      };
    });

    return tx();
  }

  getTaskPreparation(taskId: string): TaskPreparationRecord | null {
    const row = this.db
      .prepare("SELECT * FROM task_preparations WHERE task_id = ?")
      .get(taskId) as TaskPreparationRow | undefined;
    return row ? rowToTaskPreparation(row) : null;
  }

  listReadSets(taskId: string): ReadSetRecord[] {
    const graph = hasDatabaseTable(this.db, "artifact_heads");
    const currentOnly = graph && this.db.prepare("SELECT 1 FROM artifact_heads WHERE task_id = ?").get(taskId);
    const rows = this.db
      .prepare(`SELECT * FROM read_sets WHERE task_id = ? ${currentOnly ? "AND artifact_id IN (SELECT artifact_id FROM artifact_heads WHERE task_id = read_sets.task_id)" : graph ? "AND (artifact_id IS NULL OR artifact_id IN (SELECT id FROM artifacts WHERE logical_key IS NULL))" : ""} ORDER BY created_at ASC, rowid`)
      .all(taskId) as ReadSetRow[];
    return rows.map(row => {
      const record = rowToReadSet(row);
      // Old rows resolved aliases before canonicalization and could store MISSING.
      if (row.resource_uri !== record.resourceUri && record.resourceHash === "MISSING") {
        record.resourceHash = this.getSnapshot(row.snapshot_id).manifest.files[record.resourceUri] ?? "MISSING";
      }
      return record;
    });
  }
}
