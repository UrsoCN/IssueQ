import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IssueQService } from "@issueq/core";
import { IssueQError, ReprepareInputManifestSchema, type ReprepareInputManifest, type SnapshotRecord } from "@issueq/protocol";

/** Retained versions stay immutable and are copied out of mutable archive paths. */
export function prepareReprepareInput(service: IssueQService, taskId: string, runId: string, target: SnapshotRecord, rootCommit: string): { manifest: ReprepareInputManifest; manifestPath: string } | null {
  if (!Object.keys(service.artifactGraph.getHeads(taskId)).length) return null;
  service.db.transaction(() => service.artifactGraph.validate(taskId, target))();
  const context = service.getTaskPreparation(taskId)?.reprepare;
  if (!context) return null;
  const heads = service.artifactGraph.getHeads(taskId);
  const manifest: ReprepareInputManifest = { version: 1, taskId, runId, ...context,
    executionInput: service.getExecutionInput(taskId, rootCommit), retainedArtifacts: [] };
  const directory = path.join(service.paths.artifactsDir, runId, "reprepare");
  fs.mkdirSync(directory, { recursive: true });
  for (const artifact of Object.values(heads)) {
    if (context.invalidKeys.includes(artifact.logicalKey!)) continue;
    let bytes: Buffer;
    try { bytes = fs.readFileSync(artifact.contentPath); }
    catch { throw new IssueQError("INVALID_INPUT", "Retained Artifact is missing; prepare again", { artifactId: artifact.id }); }
    if (!artifact.contentHash || crypto.createHash("sha256").update(bytes).digest("hex") !== artifact.contentHash) throw new IssueQError("INVALID_INPUT", "Retained Artifact bytes changed; prepare again", { artifactId: artifact.id });
    const contentPath = path.join(directory, `retained-${manifest.retainedArtifacts.length}`);
    fs.writeFileSync(contentPath, bytes);
    manifest.retainedArtifacts.push({ id: artifact.id, logicalKey: artifact.logicalKey!, version: artifact.version!, snapshotId: artifact.snapshotId!,
      contentPath, contentHash: artifact.contentHash, dependsOn: service.artifactGraph.getDependencies(artifact.id) });
  }
  const manifestPath = path.join(directory, "input.json");
  fs.writeFileSync(manifestPath, JSON.stringify(ReprepareInputManifestSchema.parse(manifest), null, 2) + "\n");
  return { manifest, manifestPath };
}

export function assertReprepareInputCurrent(service: IssueQService, manifest: ReprepareInputManifest): void {
  const context = service.getTaskPreparation(manifest.taskId)?.reprepare;
  if (!context || context.targetSnapshotId !== manifest.targetSnapshotId ||
    JSON.stringify(context.invalidKeys) !== JSON.stringify(manifest.invalidKeys) || JSON.stringify(context.expectedHeads) !== JSON.stringify(manifest.expectedHeads) ||
    service.getExecutionInput(manifest.taskId, manifest.executionInput.rootCommit).inputKey !== manifest.executionInput.inputKey) {
    throw new IssueQError("DEPENDENCY_UNSATISFIED", "Partial Reprepare inputs changed; retry on the current subgraph");
  }
  for (const artifact of manifest.retainedArtifacts) {
    try { if (crypto.createHash("sha256").update(fs.readFileSync(artifact.contentPath)).digest("hex") === artifact.contentHash) continue; }
    catch { /* Stable failure for a removed copied input. */ }
    throw new IssueQError("INVALID_INPUT", "Retained Reprepare input is missing or changed", { artifactId: artifact.id });
  }
}
