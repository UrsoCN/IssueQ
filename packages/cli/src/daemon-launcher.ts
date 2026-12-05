import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

export async function getRunningDaemonClient(
  repoRoot: string,
): Promise<DaemonClient | null> {
  const client = DaemonClient.forRepo(repoRoot);
  if (await client.isReachable()) {
    return client;
  }
  return null;
}

export async function ensureDaemonRunning(repoRoot: string): Promise<DaemonClient> {
  const existing = await getRunningDaemonClient(repoRoot);
  if (existing) {
    return existing;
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

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const client = DaemonClient.forRepo(repoRoot);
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
