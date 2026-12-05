import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach } from "vitest";
import { IssueQService } from "@issueq/core";
import { runGit } from "@issueq/git";

/** Register resources immediately; dispose them in reverse creation order even after failures. */
export function createTestScope() {
  const cleanups: Array<() => void | Promise<void>> = [];
  const defer = (cleanup: () => void | Promise<void>): void => {
    cleanups.push(cleanup);
  };

  afterEach(async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Test resource cleanup failed");
  });

  return {
    defer,
    tempDir(prefix: string): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      defer(() => fs.rmSync(dir, { recursive: true, force: true }));
      return dir;
    },
    initWorkspace(...args: Parameters<typeof IssueQService.initWorkspace>) {
      const result = IssueQService.initWorkspace(...args);
      defer(() => {
        if (result.service.db.open) result.service.close();
      });
      return result;
    },
  };
}

export async function createTestGitRepo(
  scope: ReturnType<typeof createTestScope>,
  prefix: string,
  files: Record<string, string> = { "README.md": "# IssueQ Test Repo\n" },
): Promise<string> {
  const dir = scope.tempDir(prefix);
  await runGit(dir, ["init"]);
  await runGit(dir, ["config", "user.email", "test@issueq.local"]);
  await runGit(dir, ["config", "user.name", "IssueQ Test"]);
  await runGit(dir, ["config", "commit.gpgSign", "false"]);
  await runGit(dir, ["config", "core.hooksPath", path.join(dir, ".git", "test-hooks")]);
  for (const [filename, contents] of Object.entries(files)) {
    const file = path.join(dir, filename);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }
  await runGit(dir, ["add", "."]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

/** A timeout reports the observed state instead of returning a value that failed the predicate. */
export async function waitFor<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 5_000,
  description = "expected state",
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let last: T;
  do {
    last = await read();
    if (predicate(last)) return last;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(25, remaining)));
  } while (performance.now() < deadline);
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}. Last state: ${inspect(last!, { depth: 4, maxArrayLength: 20 })}`);
}
