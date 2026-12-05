import fs from "node:fs";
import path from "node:path";
import { runGit } from "./git.js";

export interface WorktreeInfo {
  path: string;
  head: string | null;
  branch: string | null;
}

export class WorktreeManager {
  constructor(
    private readonly repoRoot: string,
    private readonly worktreesDir: string,
  ) {}

  pathFor(name: string): string {
    return path.join(this.worktreesDir, name.replace(/[^a-zA-Z0-9._-]/g, "_"));
  }

  async create(options: {
    name: string;
    baseRef?: string;
    branchName?: string;
  }): Promise<WorktreeInfo> {
    fs.mkdirSync(this.worktreesDir, { recursive: true });
    const targetPath = this.pathFor(options.name);
    const baseRef = options.baseRef ?? "HEAD";

    if (options.branchName) {
      await runGit(this.repoRoot, [
        "worktree",
        "add",
        "-b",
        options.branchName,
        targetPath,
        baseRef,
      ]);
    } else {
      await runGit(this.repoRoot, [
        "worktree",
        "add",
        "--detach",
        targetPath,
        baseRef,
      ]);
    }

    const { stdout: head } = await runGit(targetPath, ["rev-parse", "HEAD"]);
    return {
      path: targetPath,
      head: head || null,
      branch: options.branchName ?? null,
    };
  }

  async list(): Promise<WorktreeInfo[]> {
    const { stdout } = await runGit(this.repoRoot, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    const blocks = stdout
      .split(/\n\n+/)
      .map((b) => b.trim())
      .filter(Boolean);

    const results: WorktreeInfo[] = [];
    for (const block of blocks) {
      let wtPath = "";
      let head: string | null = null;
      let branch: string | null = null;
      for (const line of block.split("\n")) {
        if (line.startsWith("worktree ")) {
          wtPath = line.slice("worktree ".length).trim();
        } else if (line.startsWith("HEAD ")) {
          head = line.slice("HEAD ".length).trim();
        } else if (line.startsWith("branch ")) {
          branch = line.slice("branch ".length).trim();
        }
      }
      if (wtPath) {
        results.push({ path: wtPath, head, branch });
      }
    }
    return results;
  }

  async remove(targetPath: string, options: { force?: boolean } = {}): Promise<void> {
    const args = ["worktree", "remove"];
    if (options.force) {
      args.push("--force");
    }
    args.push(targetPath);
    await runGit(this.repoRoot, args);
  }

  async prune(): Promise<void> {
    await runGit(this.repoRoot, ["worktree", "prune"]);
  }

  async cleanupExpired(options: {
    maxAgeMs: number;
    excludePaths?: Iterable<string>;
    force?: boolean;
    nowMs?: number;
  }): Promise<string[]> {
    if (!fs.existsSync(this.worktreesDir)) {
      return [];
    }

    const nowMs = options.nowMs ?? Date.now();
    const managedRoot = fs.realpathSync(this.worktreesDir);
    const excluded = new Set<string>();
    if (options.excludePaths) {
      for (const p of options.excludePaths) {
        const resolved = fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
        excluded.add(resolved);
      }
    }

    const removed: string[] = [];
    const registered = await this.list();
    const registeredRealPaths = new Set<string>();

    for (const wt of registered) {
      const wtReal = fs.existsSync(wt.path)
        ? fs.realpathSync(wt.path)
        : path.resolve(wt.path);
      registeredRealPaths.add(wtReal);

      if (!wtReal.startsWith(managedRoot + path.sep)) {
        continue;
      }
      if (excluded.has(wtReal)) {
        continue;
      }

      try {
        const stat = fs.statSync(wtReal);
        if (nowMs - stat.mtimeMs >= options.maxAgeMs) {
          await this.remove(wt.path, { force: options.force ?? true });
          removed.push(wtReal);
        }
      } catch {
        // Ignore worktrees that disappeared concurrently
      }
    }

    // Also remove unlinked orphan directories inside managed worktreesDir
    for (const entry of fs.readdirSync(managedRoot)) {
      const entryPath = path.join(managedRoot, entry);
      if (registeredRealPaths.has(entryPath) || excluded.has(entryPath)) {
        continue;
      }
      try {
        const stat = fs.statSync(entryPath);
        if (stat.isDirectory() && nowMs - stat.mtimeMs >= options.maxAgeMs) {
          fs.rmSync(entryPath, { recursive: true, force: true });
          removed.push(entryPath);
        }
      } catch {
        // Ignore concurrent removal
      }
    }

    await this.prune();
    return removed;
  }
}
