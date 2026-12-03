import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorktreeManager,
  getHeadCommit,
  getRepoRoot,
  isGitRepo,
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
});
