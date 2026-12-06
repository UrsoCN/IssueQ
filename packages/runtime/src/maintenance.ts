import fs from "node:fs";
import path from "node:path";
import { isTerminalAgentRunStatus, type IssueQService, type ResourceScoreboard } from "@issueq/core";
import { isGitRepo, runGit, WorktreeManager } from "@issueq/git";
import { toIssueQError, type GcOutput, type StorageStatus } from "@issueq/protocol";

function worktreePaths(service: IssueQService): string[] {
  const root = service.paths.worktreesDir;
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => path.join(root, entry.name));
}

/** Count directories not already represented by active reservations, including failed cleanup. */
export function refreshWorktreeAccounting(service: IssueQService, scoreboard: ResourceScoreboard, recordSample = false): void {
  const paths = worktreePaths(service);
  const activePaths = new Set(service.listActiveRuns().map(run => run.worktreePath));
  scoreboard.setRetainedWorktreeCount(paths.filter(target => !activePaths.has(target)).length);
  if (recordSample) service.metrics.sampleResources({ worktrees: paths.length });
}

async function diskBytes(root: string): Promise<number> {
  let bytes = 0;
  const pending = [root];
  while (pending.length) {
    const target = pending.pop()!;
    try {
      const stat = await fs.promises.lstat(target);
      if (stat.isDirectory()) pending.push(...(await fs.promises.readdir(target)).map(name => path.join(target, name)));
      else bytes += stat.size; // Never follow symlinks outside the managed tree.
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return bytes;
}

const storageScans = new WeakMap<IssueQService, { expiresAt: number; promise: Promise<{ worktreeBytes: number; artifactBytes: number }> }>();
const STORAGE_BYTES_TTL_MS = 1000;

export async function getStorageStatus(service: IssueQService): Promise<StorageStatus> {
  const paths = worktreePaths(service);
  const activePaths = new Set(service.listActiveRuns().map(run => run.worktreePath));
  let scan = storageScans.get(service);
  if (!scan || Date.now() >= scan.expiresAt) {
    const promise = Promise.all([diskBytes(service.paths.worktreesDir), diskBytes(service.paths.artifactsDir)])
      .then(([worktreeBytes, artifactBytes]) => ({ worktreeBytes, artifactBytes }));
    scan = { expiresAt: Number.POSITIVE_INFINITY, promise }; // Share even a slow scan until it settles.
    const current = scan;
    storageScans.set(service, scan);
    void promise.then(() => { current.expiresAt = Date.now() + STORAGE_BYTES_TTL_MS; }, () => {
      if (storageScans.get(service) === current) storageScans.delete(service);
    });
  }
  const { worktreeBytes, artifactBytes } = await scan.promise;
  return { actualWorktrees: paths.length, retainedWorktrees: paths.filter(target => !activePaths.has(target)).length, worktreeBytes, artifactBytes };
}

function contains(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function realOrResolved(target: string): string {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

/** Only known, terminal, expired resources are candidates. Snapshot / artifact metadata is retained. */
export async function collectGarbage(service: IssueQService, apply = false): Promise<GcOutput> {
  const result: GcOutput = { apply, candidates: [], protected: [], removed: [], errors: [] };
  const retention = service.loadConfig().retention;
  const inventory = service.getMaintenanceInventory();
  const root = service.paths.worktreesDir;
  const rootIsSafe = !fs.existsSync(root) || !fs.lstatSync(root).isSymbolicLink();
  const artifactPaths = inventory.artifacts.flatMap(artifact => {
    const target = path.resolve(service.paths.repoRoot, artifact.contentPath);
    return [target, realOrResolved(target)]; // Both the referenced symlink and its target must survive.
  });
  const now = Date.now();
  for (const target of worktreePaths(service)) {
    const owners = inventory.runs.filter(run => run.worktreePath === target);
    let reason = "retention_expired";
    if (!rootIsSafe || fs.lstatSync(target).isSymbolicLink()) reason = "symlink";
    else if (!owners.length) reason = "unknown_owner";
    else if (owners.some(run => !isTerminalAgentRunStatus(run.status) || inventory.pinnedRuns.has(run.id))) reason = "active_run_or_pin";
    else if (artifactPaths.some(artifact => contains(realOrResolved(target), artifact))) reason = "artifact_reference";
    else if (owners.some(run => now - Date.parse(run.updatedAt) < retention.worktreeMs)) reason = "retention_window";
    (reason === "retention_expired" ? result.candidates : result.protected).push({ kind: "worktree", target, reason });
  }

  const git = await isGitRepo(service.paths.repoRoot);
  const refs = new Map<string, string>();
  if (git) {
    const { stdout } = await runGit(service.paths.repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/issueq/inputs/", "refs/issueq/runs/"]);
    for (const line of stdout.split("\n").filter(Boolean)) {
      const [ref, commit] = line.split(" "); if (ref && commit) refs.set(ref, commit);
    }
    const protectedCommits = new Set(inventory.protectedCommits);
    for (const snapshot of inventory.snapshots) if (inventory.protectedSnapshots.has(snapshot.id)) protectedCommits.add(snapshot.gitCommit);
    for (const run of inventory.runs) if (!isTerminalAgentRunStatus(run.status)) {
      if (run.baseCommit) protectedCommits.add(run.baseCommit);
      if (run.outputCommit) protectedCommits.add(run.outputCommit);
    }
    for (const [target, commit] of refs) {
      const snapshot = inventory.snapshots.find(item => target === `refs/issueq/inputs/${item.id}`);
      const run = inventory.runs.find(item => target === `refs/issueq/runs/${item.id}`);
      let reason = "retention_expired";
      if (!snapshot && !run) reason = "unknown_owner";
      else if (protectedCommits.has(commit) || (snapshot && inventory.protectedSnapshots.has(snapshot.id)) || (run && inventory.pinnedRuns.has(run.id))) reason = "snapshot_or_task_reference";
      else if (run && !isTerminalAgentRunStatus(run.status)) reason = "active_run_or_pin";
      else if (now - Date.parse(snapshot?.createdAt ?? run!.updatedAt) < retention.refMs) reason = "retention_window";
      (reason === "retention_expired" ? result.candidates : result.protected).push({ kind: "ref", target, reason });
    }
  }
  // Retention never discards uncommitted work added after result capture.
  if (git) for (const item of [...result.candidates]) {
    if (item.kind !== "worktree" || !fs.existsSync(path.join(item.target, ".git"))) continue;
    try {
      const { stdout } = await runGit(item.target, ["status", "--porcelain"]);
      const { stdout: head } = await runGit(item.target, ["rev-parse", "HEAD"]);
      const owners = inventory.runs.filter(run => run.worktreePath === item.target);
      const unrecorded = !owners.some(run => head === (run.outputCommit ?? run.baseCommit));
      if (stdout || unrecorded) {
        result.candidates.splice(result.candidates.indexOf(item), 1);
        result.protected.push({ ...item, reason: stdout ? "uncommitted_changes" : "unrecorded_commit" });
      }
    } catch (error) {
      // Unknown local state is protected, not deleted; one damaged checkout must not block others.
      result.candidates.splice(result.candidates.indexOf(item), 1);
      result.protected.push({ ...item, reason: "git_status_unavailable" });
      result.errors.push({ target: item.target, message: toIssueQError(error).message });
      if (apply) {
        const owner = inventory.runs.find(run => run.worktreePath === item.target);
        try { service.recordDiagnostic({ stage: "gc", taskId: owner?.taskId, runId: owner?.id }, error); }
        catch { /* The returned error remains visible if diagnostics cannot be persisted. */ }
      }
    }
  }
  if (!apply) return result;
  storageScans.delete(service); // Applied maintenance must not leave byte totals cached.
  const manager = new WorktreeManager(service.paths.repoRoot, root);
  const registered = new Set(git ? (await manager.list()).map(item => path.resolve(item.path)) : []);
  for (const item of result.candidates) {
    try {
      // The Supervisor holds admission / RPC mutation exclusion for this entire operation.
      if (item.kind === "ref") await runGit(service.paths.repoRoot, ["update-ref", "-d", item.target, refs.get(item.target)!]);
      else if (registered.has(item.target)) await manager.remove(item.target, { force: true });
      else await fs.promises.rm(item.target, { recursive: true, force: true });
      result.removed.push(item.target);
    } catch (error) {
      const failure = toIssueQError(error);
      const owner = inventory.runs.find(run => run.worktreePath === item.target || item.target === `refs/issueq/runs/${run.id}`);
      result.errors.push({ target: item.target, message: failure.message });
      try { service.recordDiagnostic({ stage: "gc", taskId: owner?.taskId, runId: owner?.id }, error); }
      catch { /* Continue remaining candidates even if diagnostic persistence fails. */ }
    }
  }
  storageScans.delete(service);
  return result;
}
