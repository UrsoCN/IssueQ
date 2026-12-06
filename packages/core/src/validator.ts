import crypto from "node:crypto";
import type {
  ReadSetRecord,
  SnapshotRecord,
  TaskPreparationRecord,
} from "@issueq/protocol";
import { normalizeRepositoryPath as normalizePath } from "@issueq/protocol";

export interface ValidationDecision {
  invalidatedArtifactKeys?: string[];
  reusedArtifactKeys?: string[];
  valid: boolean;
  changedFiles: string[];
  invalidatedReadSets: string[];
  boundaryViolations: string[];
  deferredRefreshed: string[];
  reasons: string[];
}

/** Hash the declared resource, including directory membership additions/deletions. */
export function snapshotResourceHash(snapshot: SnapshotRecord, uri: string, kind: ReadSetRecord["resourceKind"] = "file"): string {
  const normalized = normalizePath(uri);
  if (kind === "directory") {
    const entries = Object.entries(snapshot.manifest.files).filter(([file]) => matchesBoundary(file, normalized)).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  }
  return (kind === "contract" ? snapshot.manifest.contractHashes[normalized] : undefined) ?? snapshot.manifest.files[normalized] ?? "MISSING";
}

const CONTRACT_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:contracts?|types?|schemas?|interfaces?|enums?|protocol|models?|api)[^/]*\.[^/]+$/i,
  /(?:^|\/)(?:contracts?|types?|schemas?|protocol)\//i,
  /(?:^|\/)index\.[^/]+$/i,
  /\.d\.ts$/i,
];

function parentDir(filePath: string): string | null {
  const norm = normalizePath(filePath);
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return null;
  return norm.slice(0, idx + 1);
}

export function isContractOrSharedTypePath(filePath: string): boolean {
  const norm = normalizePath(filePath);
  return CONTRACT_FILE_PATTERNS.some((re) => re.test(norm));
}

export function matchesBoundary(filePath: string, boundary: string): boolean {
  const normFile = normalizePath(filePath);
  const normBoundary = normalizePath(boundary);
  if (normBoundary === ".") return true;
  if (normFile === normBoundary) return true;
  const dirPrefix = normBoundary.endsWith("/")
    ? normBoundary
    : `${normBoundary}/`;
  return normFile.startsWith(dirPrefix);
}

/**
 * Computes all files added, modified, or deleted between two immutable snapshot file maps.
 */
export function diffSnapshotFiles(
  baseFiles: Record<string, string>,
  targetFiles: Record<string, string>,
): string[] {
  const changed = new Set<string>();
  for (const [file, hash] of Object.entries(baseFiles)) {
    if (targetFiles[file] !== hash) {
      changed.add(normalizePath(file));
    }
  }
  for (const [file, hash] of Object.entries(targetFiles)) {
    if (baseFiles[file] !== hash) {
      changed.add(normalizePath(file));
    }
  }
  return [...changed].sort();
}

/**
 * Conservative Read Set & Boundary Validator:
 * 1. Compares eager/selective read_set entries against targetSnapshot file hashes.
 * 2. Treats `deferred` read_set entries & `deferred_resources` as refresh-on-action (not stale).
 * 3. Checks explicit `watched_boundaries` for any non-deferred changed file.
 * 4. Defends against LLM silent stale reads by checking contract/shared-type files
 *    changed within the same module directories as declared read_set entries.
 */
export class SnapshotValidator {
  static validate(params: {
    baseSnapshot: SnapshotRecord;
    targetSnapshot: SnapshotRecord;
    readSets: readonly ReadSetRecord[];
    preparation: TaskPreparationRecord;
  }): ValidationDecision {
    const { baseSnapshot, targetSnapshot, readSets, preparation } = params;

    const changedFiles = diffSnapshotFiles(
      baseSnapshot.manifest.files,
      targetSnapshot.manifest.files,
    );
    const changedSet = new Set(changedFiles);

    const deferredSet = new Set<string>(
      preparation.deferredResources.map(normalizePath),
    );
    for (const rs of readSets) {
      if (rs.readPolicy === "deferred" && (!rs.resourceKind || rs.resourceKind === "file")) {
        deferredSet.add(normalizePath(rs.resourceUri));
      }
    }

    const invalidatedReadSets: string[] = [];
    const boundaryViolations: string[] = [];
    const deferredRefreshed: string[] = [];
    const reasons: string[] = [];

    const invalidatedSet = new Set<string>();
    const boundaryViolationSet = new Set<string>();
    const deferredRefreshedSet = new Set<string>();

    // 1. Evaluate declared read_set entries
    const readModuleDirs = new Set<string>();
    for (const rs of readSets) {
      const uri = normalizePath(rs.resourceUri);
      const dir = rs.resourceKind === "directory" ? uri : parentDir(uri);
      if (dir) readModuleDirs.add(dir);

      const targetHash = snapshotResourceHash(targetSnapshot, uri, rs.resourceKind);
      const fileChanged = targetHash !== rs.resourceHash || changedSet.has(uri);

      if ((!rs.resourceKind || rs.resourceKind === "file") && (rs.readPolicy === "deferred" || deferredSet.has(uri))) {
        if (fileChanged && !deferredRefreshedSet.has(uri)) {
          deferredRefreshedSet.add(uri);
          deferredRefreshed.push(uri);
        }
        continue;
      }

      if (fileChanged) {
        if (!invalidatedSet.has(uri)) {
          invalidatedSet.add(uri);
          invalidatedReadSets.push(uri);
          reasons.push(
            `read_set_changed:${uri} (policy=${rs.readPolicy}, importance=${rs.importance})`,
          );
        }
      }
    }

    // Track any explicitly deferred resources that changed
    for (const defUri of deferredSet) {
      if (changedSet.has(defUri) && !deferredRefreshedSet.has(defUri)) {
        deferredRefreshedSet.add(defUri);
        deferredRefreshed.push(defUri);
      }
    }

    // 2. Check explicit watched_boundaries
    for (const file of changedFiles) {
      if (deferredSet.has(file)) continue;
      for (const boundary of preparation.watchedBoundaries) {
        if (matchesBoundary(file, boundary)) {
          if (!boundaryViolationSet.has(file)) {
            boundaryViolationSet.add(file);
            boundaryViolations.push(file);
            reasons.push(`watched_boundary_changed:${file} (boundary=${boundary})`);
          }
          break;
        }
      }
    }

    // 3. Conservative anti-silent-stale-read check: contract / shared-type changes
    //    within the same module directory as any declared read_set resource
    for (const file of changedFiles) {
      if (deferredSet.has(file) || invalidatedSet.has(file) || boundaryViolationSet.has(file)) {
        continue;
      }
      if (!isContractOrSharedTypePath(file)) continue;
      for (const moduleDir of readModuleDirs) {
        if (matchesBoundary(file, moduleDir)) {
          boundaryViolationSet.add(file);
          boundaryViolations.push(file);
          reasons.push(
            `conservative_contract_changed:${file} (module=${moduleDir})`,
          );
          break;
        }
      }
    }

    // 4. Explicit contractHashes diff in snapshot manifests
    const changedContracts = diffSnapshotFiles(
      baseSnapshot.manifest.contractHashes,
      targetSnapshot.manifest.contractHashes,
    );
    for (const contractKey of changedContracts) {
      if (deferredSet.has(contractKey)) continue;
      const matchesWatched = preparation.watchedBoundaries.some((b) =>
        matchesBoundary(contractKey, b),
      );
      const matchesModule = [...readModuleDirs].some((d) =>
        matchesBoundary(contractKey, d),
      );
      if ((matchesWatched || matchesModule) && !boundaryViolationSet.has(contractKey)) {
        boundaryViolationSet.add(contractKey);
        boundaryViolations.push(contractKey);
        reasons.push(`contract_hash_changed:${contractKey}`);
      }
    }

    return {
      valid: invalidatedReadSets.length === 0 && boundaryViolations.length === 0,
      changedFiles,
      invalidatedReadSets,
      boundaryViolations,
      deferredRefreshed,
      reasons,
    };
  }
}
