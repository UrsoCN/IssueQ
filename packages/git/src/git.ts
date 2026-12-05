import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { IssueQError } from "@issueq/protocol";

const execFileAsync = promisify(execFile);

export async function runGit(
  cwd: string,
  args: readonly string[],
  options: { env?: Record<string, string>; input?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  try {
    const execution = execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    });
    if (options.input !== undefined) {
      execution.child.stdin?.on("error", () => { /* Git's exit / stderr owns early pipe failures. */ });
      execution.child.stdin?.end(options.input);
    }
    const res = await execution;
    return {
      stdout: res.stdout.trim(),
      stderr: res.stderr.trim(),
    };
  } catch (err) {
    const e = err as { stderr?: string; message?: string; code?: number };
    throw new IssueQError(
      "GIT_ERROR",
      `git ${args.join(" ")} failed: ${e.stderr?.trim() || e.message || String(err)}`,
      { cwd, args: [...args], code: e.code },
    );
  }
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return stdout === "true";
  } catch {
    return false;
  }
}

export async function getRepoRoot(cwd: string): Promise<string> {
  const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  return stdout;
}

export async function getHeadCommit(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "HEAD"]);
    return stdout || null;
  } catch {
    return null;
  }
}

export async function getCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(cwd, [
      "symbolic-ref",
      "--short",
      "HEAD",
    ]);
    return stdout || null;
  } catch {
    return null;
  }
}

export async function getStatusPorcelain(cwd: string): Promise<string> {
  const { stdout } = await runGit(cwd, ["status", "--porcelain"]);
  return stdout;
}

export interface WorktreeCaptureResult {
  baseCommit: string | null;
  headCommit: string | null;
  hasNewCommit: boolean;
  isDirty: boolean;
  dirtyFiles: string[];
  changedFiles: string[];
  diffStat: string;
}

export async function captureWorktreeResult(
  worktreePath: string,
  baseCommit: string | null,
): Promise<WorktreeCaptureResult> {
  const headCommit = await getHeadCommit(worktreePath);
  const hasNewCommit = Boolean(headCommit && headCommit !== baseCommit);
  const porcelain = await getStatusPorcelain(worktreePath);
  const dirtyFiles = porcelain
    ? porcelain
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  const isDirty = dirtyFiles.length > 0;

  let changedFiles: string[] = [];
  let diffStat = "";

  if (hasNewCommit && baseCommit && headCommit) {
    const range = `${baseCommit}..${headCommit}`;
    const names = await runGit(worktreePath, ["diff", "--name-only", range]);
    changedFiles = names.stdout
      ? names.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
      : [];
    const stat = await runGit(worktreePath, ["diff", "--stat", range]);
    diffStat = stat.stdout;
  } else if (isDirty) {
    const stat = await runGit(worktreePath, ["diff", "--stat"]);
    diffStat = stat.stdout;
  }

  return {
    baseCommit,
    headCommit,
    hasNewCommit,
    isDirty,
    dirtyFiles,
    changedFiles,
    diffStat,
  };
}

function sanitizeRefSegment(segment: string): string {
  const cleaned = segment
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+|\.+$/g, "");
  if (!cleaned) {
    throw new IssueQError(
      "INVALID_INPUT",
      `Invalid Git ref segment: ${segment}`,
      { segment },
    );
  }
  return cleaned;
}

export async function anchorCommitRef(
  repoRoot: string,
  refName: string,
  commitSha: string,
): Promise<void> {
  if (!refName.startsWith("refs/issueq/")) {
    throw new IssueQError(
      "INVALID_INPUT",
      `Ref name must start with "refs/issueq/": ${refName}`,
      { refName },
    );
  }
  const sha = commitSha.trim();
  if (!sha) {
    throw new IssueQError("INVALID_INPUT", "Commit SHA must not be empty");
  }
  await runGit(repoRoot, ["update-ref", refName, sha]);
}

export async function anchorRunCommit(
  repoRoot: string,
  runId: string,
  commitSha: string,
  taskId?: string,
): Promise<{ runRef: string; taskRef?: string }> {
  const runRef = `refs/issueq/runs/${sanitizeRefSegment(runId)}`;
  await anchorCommitRef(repoRoot, runRef, commitSha);
  if (taskId) {
    const taskRef = `refs/issueq/tasks/${sanitizeRefSegment(taskId)}`;
    await anchorCommitRef(repoRoot, taskRef, commitSha);
    return { runRef, taskRef };
  }
  return { runRef };
}

export async function resolveRef(
  repoRoot: string,
  refName: string,
): Promise<string | null> {
  try {
    const { stdout } = await runGit(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      refName,
    ]);
    return stdout || null;
  } catch {
    return null;
  }
}

export async function deleteRef(
  repoRoot: string,
  refName: string,
): Promise<void> {
  if (!refName.startsWith("refs/issueq/")) {
    throw new IssueQError(
      "INVALID_INPUT",
      `Ref name must start with "refs/issueq/": ${refName}`,
      { refName },
    );
  }
  await runGit(repoRoot, ["update-ref", "-d", refName]);
}

export async function listIssueQRefs(
  repoRoot: string,
  prefix = "refs/issueq/",
): Promise<Array<{ ref: string; sha: string }>> {
  const { stdout } = await runGit(repoRoot, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    prefix,
  ]);
  if (!stdout) return [];
  const results: Array<{ ref: string; sha: string }> = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx === -1) continue;
    results.push({
      ref: trimmed.slice(0, spaceIdx),
      sha: trimmed.slice(spaceIdx + 1).trim(),
    });
  }
  return results;
}

/**
 * Captures deterministic Git blob SHA hashes for all tracked files at `commitRef`.
 * Uses `git ls-tree -r -z` via execFile (no shell interpolation).
 */
export async function captureGitFileHashes(
  cwd: string,
  commitRef = "HEAD",
): Promise<Record<string, string>> {
  const { stdout } = await runGit(cwd, ["ls-tree", "-r", "-z", commitRef]);
  const files: Record<string, string> = {};
  if (!stdout) return files;

  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const tabIdx = entry.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
    const filePath = entry.slice(tabIdx + 1);
    const sha = meta[2];
    if (sha && filePath) {
      files[filePath] = sha;
    }
  }
  return files;
}

export async function listChangedFilesBetweenCommits(
  cwd: string,
  fromCommit: string,
  toCommit: string,
): Promise<string[]> {
  if (fromCommit === toCommit) return [];
  const { stdout } = await runGit(cwd, [
    "diff",
    "--name-only",
    fromCommit,
    toCommit,
  ]);
  if (!stdout) return [];
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** Compose immutable dependency tips without touching a worktree or index. */
export async function composeDependencyCommit(cwd: string, rootCommit: string, commits: readonly string[]): Promise<string> {
  let current = rootCommit;
  for (const commit of commits) {
    // A merge which is already contained is unnecessary; a descendant can be used directly.
    if (current === commit) continue;
    const bases = (await runGit(cwd, ["merge-base", current, commit])).stdout.split("\n");
    if (bases.includes(commit)) continue;
    if (bases.includes(current)) { current = commit; continue; }
    const { stdout } = await runGit(cwd, ["merge-tree", "--write-tree", current, commit]);
    const tree = stdout.split("\n")[0]!;
    current = (await runGit(cwd, ["-c", "commit.gpgSign=false", "commit-tree", tree,
      "-p", current, "-p", commit, "-m", "IssueQ dependency input"], {
      env: {
        GIT_AUTHOR_NAME: "IssueQ", GIT_AUTHOR_EMAIL: "input@issueq.local",
        GIT_COMMITTER_NAME: "IssueQ", GIT_COMMITTER_EMAIL: "input@issueq.local",
        GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
      },
    })).stdout;
  }
  return current;
}
