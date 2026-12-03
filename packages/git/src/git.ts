import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { IssueQError } from "@issueq/protocol";

const execFileAsync = promisify(execFile);

export async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync("git", [...args], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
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
