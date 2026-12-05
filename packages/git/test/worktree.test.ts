import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorktreeManager,
  anchorRunCommit,
  captureGitFileHashes,
  captureWorktreeResult,
  deleteRef,
  getHeadCommit,
  getRepoRoot,
  isGitRepo,
  listChangedFilesBetweenCommits,
  listIssueQRefs,
  resolveRef,
  runGit,
} from "@issueq/git";

const tempDirs: string[] = [];

async function makeTempGitRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-git-test-"));
  tempDirs.push(dir);
  await runGit(dir, ["init"]);
  await runGit(dir, ["config", "user.email", "test@issueq.local"]);
  await runGit(dir, ["config", "user.name", "IssueQ Test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# Test Repo\n", "utf8");
  await runGit(dir, ["add", "README.md"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@issueq/git", () => {
  it("creates, lists, and removes isolated worktrees", async () => {
    const repo = await makeTempGitRepo();
    expect(await isGitRepo(repo)).toBe(true);
    expect(await getRepoRoot(repo)).toBe(fs.realpathSync(repo));

    const head = await getHeadCommit(repo);
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const wtDir = path.join(repo, ".issueq", "worktrees");
    const manager = new WorktreeManager(repo, wtDir);
    const created = await manager.create({ name: "TASK-1-RUN-1" });

    expect(fs.existsSync(created.path)).toBe(true);
    expect(created.head).toBe(head);

    const listed = await manager.list();
    expect(listed.some((w) => w.path === fs.realpathSync(created.path))).toBe(
      true,
    );

    await manager.remove(created.path, { force: true });
    expect(fs.existsSync(created.path)).toBe(false);
  });

  it("captures new commits, diff summaries, and anchors refs that survive worktree removal", async () => {
    const repo = await makeTempGitRepo();
    const baseCommit = await getHeadCommit(repo);
    const wtDir = path.join(repo, ".issueq", "worktrees");
    const manager = new WorktreeManager(repo, wtDir);
    const wt = await manager.create({ name: "TASK-2-RUN-2" });

    // Before changes: no new commit, clean
    const before = await captureWorktreeResult(wt.path, baseCommit);
    expect(before.hasNewCommit).toBe(false);
    expect(before.isDirty).toBe(false);

    // Dirty uncommitted file
    fs.writeFileSync(path.join(wt.path, "feature.ts"), "export const x = 1;\n", "utf8");
    const dirty = await captureWorktreeResult(wt.path, baseCommit);
    expect(dirty.hasNewCommit).toBe(false);
    expect(dirty.isDirty).toBe(true);
    expect(dirty.dirtyFiles.some((f) => f.includes("feature.ts"))).toBe(true);

    // Commit change in detached worktree
    await runGit(wt.path, ["add", "feature.ts"]);
    await runGit(wt.path, ["commit", "-m", "feat: add feature"]);

    const after = await captureWorktreeResult(wt.path, baseCommit);
    expect(after.hasNewCommit).toBe(true);
    expect(after.isDirty).toBe(false);
    expect(after.headCommit).not.toBe(baseCommit);
    expect(after.changedFiles).toEqual(["feature.ts"]);
    expect(after.diffStat).toContain("feature.ts");

    // Anchor commit under refs/issueq/runs/<runId> and refs/issueq/tasks/<taskId>
    const refs = await anchorRunCommit(repo, "RUN-2", after.headCommit!, "TASK-2");
    expect(refs.runRef).toBe("refs/issueq/runs/RUN-2");
    expect(refs.taskRef).toBe("refs/issueq/tasks/TASK-2");

    // Remove the detached worktree and verify anchored refs still resolve
    await manager.remove(wt.path, { force: true });
    expect(await resolveRef(repo, refs.runRef)).toBe(after.headCommit);
    expect(await resolveRef(repo, refs.taskRef!)).toBe(after.headCommit);

    const listedRefs = await listIssueQRefs(repo);
    expect(listedRefs.map((r) => r.ref).sort()).toEqual([
      "refs/issueq/runs/RUN-2",
      "refs/issueq/tasks/TASK-2",
    ]);

    await deleteRef(repo, refs.runRef);
    expect(await resolveRef(repo, refs.runRef)).toBeNull();
  });

  it("cleans up expired worktrees while preserving active excluded ones", async () => {
    const repo = await makeTempGitRepo();
    const wtDir = path.join(repo, ".issueq", "worktrees");
    const manager = new WorktreeManager(repo, wtDir);

    const oldWt = await manager.create({ name: "TASK-OLD-RUN-1" });
    const oldWtRealPath = fs.realpathSync(oldWt.path);
    const activeWt = await manager.create({ name: "TASK-ACTIVE-RUN-2" });

    // Backdate both directories to 2 hours ago
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(oldWt.path, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(activeWt.path, twoHoursAgo, twoHoursAgo);

    const removed = await manager.cleanupExpired({
      maxAgeMs: 60 * 60 * 1000,
      excludePaths: [activeWt.path],
    });

    expect(removed).toEqual([oldWtRealPath]);
    expect(fs.existsSync(oldWt.path)).toBe(false);
    expect(fs.existsSync(activeWt.path)).toBe(true);

    await manager.remove(activeWt.path, { force: true });
  });

  it("captures deterministic Git file blob hashes and diffs changed files between commits", async () => {
    const repo = await makeTempGitRepo();
    const c1 = (await getHeadCommit(repo))!;
    const hashes1 = await captureGitFileHashes(repo, c1);
    expect(hashes1["README.md"]).toMatch(/^[0-9a-f]{40}$/);

    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "api.ts"), "export const v = 1;\n", "utf8");
    await runGit(repo, ["add", "src/api.ts"]);
    await runGit(repo, ["commit", "-m", "feat: add api"]);
    const c2 = (await getHeadCommit(repo))!;

    const hashes2 = await captureGitFileHashes(repo, c2);
    expect(hashes2["README.md"]).toBe(hashes1["README.md"]);
    expect(hashes2["src/api.ts"]).toMatch(/^[0-9a-f]{40}$/);

    const changed = await listChangedFilesBetweenCommits(repo, c1, c2);
    expect(changed).toEqual(["src/api.ts"]);
  });
});
