import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveIssueQPaths } from "@issueq/core";
import { getRepoRoot, isGitRepo } from "@issueq/git";
import { IssueQError } from "@issueq/protocol";
import { DaemonClient } from "@issueq/runtime";

export async function detectWorkspaceRoot(cwd?: string): Promise<string> {
  const dir = path.resolve(cwd ?? process.cwd());
  if (await isGitRepo(dir)) {
    return getRepoRoot(dir);
  }
  return dir;
}

export async function ensureDaemonRunning(repoRoot: string): Promise<DaemonClient> {
  const paths = resolveIssueQPaths(repoRoot);
  const client = new DaemonClient(paths.socketPath);
  if (await client.isReachable()) {
    return client;
  }

  const binPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "bin.js",
  );
  const child = spawn(
    process.execPath,
    [binPath, "daemon", "run", "--cwd", repoRoot],
    {
      detached: true,
      stdio: "ignore",
      cwd: repoRoot,
    },
  );
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await client.isReachable()) {
      return client;
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  throw new IssueQError(
    "DAEMON_UNAVAILABLE",
    `Failed to start IssueQ daemon for ${repoRoot}`,
  );
}
