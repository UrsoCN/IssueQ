import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IssueQService } from "@issueq/core";
import { ActionInputManifestSchema, IssueQError, type ActionInputManifest, type SnapshotRecord } from "@issueq/protocol";

const sha256 = (bytes: Buffer): string => crypto.createHash("sha256").update(bytes).digest("hex");

export function verifyActionArtifacts(input: ActionInputManifest): void {
  for (const artifact of input.artifacts) {
    try {
      if (sha256(fs.readFileSync(artifact.contentPath)) === artifact.contentHash) continue;
    } catch { /* Report a stable domain error for missing as well as replaced artifacts. */ }
    throw new IssueQError("INVALID_INPUT", "Action artifact is missing or changed; prepare again", { artifactId: artifact.id, contentPath: artifact.contentPath });
  }
}

export function prepareActionInput(service: IssueQService, runId: string, snapshot: SnapshotRecord, workspace: string): { manifest: ActionInputManifest; manifestPath: string } | null {
  const run = service.getRun(runId);
  const prep = service.getTaskPreparation(run.taskId);
  if (!prep) return null;
  if (prep.validatedSnapshotId !== snapshot.id) throw new IssueQError("INVALID_INPUT", "Preparation was not validated for the Action Snapshot");
  const available = service.snapshots.listPreparationArtifacts(run.taskId);
  const artifacts = prep.manifest.artifacts.map((art) => {
    const record = available.find((item) => item.kind === art.kind && item.contentPath === art.contentPath);
    if (!record?.contentHash) throw new IssueQError("INVALID_INPUT", "Preparation artifact has no validated content hash; prepare again", { contentPath: art.contentPath });
    return { id: record.id, kind: record.kind, contentPath: record.contentPath, contentHash: record.contentHash };
  });
  const manifest: ActionInputManifest = { version: 1, taskId: run.taskId, runId, snapshotId: snapshot.id,
    gitCommit: snapshot.gitCommit, preparationSnapshotId: prep.baseSnapshotId, artifacts, assumptions: prep.assumptions, deferredResources: [] };
  verifyActionArtifacts(manifest);
  const directory = path.join(service.paths.artifactsDir, runId, "action");
  fs.mkdirSync(directory, { recursive: true });
  manifest.artifacts = artifacts.map((art, index) => {
    const bytes = fs.readFileSync(art.contentPath);
    if (sha256(bytes) !== art.contentHash) throw new IssueQError("INVALID_INPUT", "Artifact changed while copying Action input", { artifactId: art.id });
    const contentPath = path.join(directory, `artifact-${index}`);
    fs.writeFileSync(contentPath, bytes);
    return { ...art, contentPath };
  });
  const deferred = new Set([...prep.deferredResources, ...service.listReadSets(run.taskId).filter((read) => read.readPolicy === "deferred").map((read) => read.resourceUri)]);
  for (const resource of deferred) {
    const resourceUri = path.posix.normalize(resource.replaceAll("\\", "/"));
    if (path.posix.isAbsolute(resourceUri) || resourceUri === ".." || resourceUri.startsWith("../")) throw new IssueQError("INVALID_INPUT", "Deferred resources must be repository-relative", { resourceUri });
    const resourceHash = snapshot.manifest.files[resourceUri] ?? null;
    let contentPath: string | null = null;
    if (resourceHash) {
      const bytes = fs.readFileSync(path.join(workspace, resourceUri));
      const hash = crypto.createHash(resourceHash.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (hash !== resourceHash) throw new IssueQError("INVALID_INPUT", "Deferred resource differs from Action Snapshot", { resourceUri });
      contentPath = path.join(directory, `deferred-${manifest.deferredResources.length}`);
      fs.writeFileSync(contentPath, bytes);
    }
    manifest.deferredResources.push({ resourceUri, resourceHash, contentPath });
  }
  const manifestPath = path.join(directory, "input.json");
  fs.writeFileSync(manifestPath, JSON.stringify(ActionInputManifestSchema.parse(manifest), null, 2) + "\n");
  return { manifest, manifestPath };
}
