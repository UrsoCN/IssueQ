import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IssueQService } from "@issueq/core";
import type { AgentRunRecord, DaemonStatusOutput, TaskRecord } from "@issueq/protocol";
import { DaemonClient, SupervisorDaemon } from "@issueq/runtime";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-runtime-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@issueq/runtime", () => {
  it("spawns async mock worker via Supervisor Unix Socket RPC and persists completion", async () => {
    const dir = makeTempDir();
    const { service } = IssueQService.initWorkspace(dir);
    service.close();

    const supervisor = new SupervisorDaemon({ repoRoot: dir });
    await supervisor.start();

    try {
      const client = new DaemonClient(supervisor.socketPath);
      const status = await client.call<DaemonStatusOutput>("daemon.status");
      expect(status.running).toBe(true);

      const task = await client.call<TaskRecord>("task.create", {
        title: "Verify async supervisor loop",
      });

      const run = await client.call<AgentRunRecord>("run.spawn", {
        taskId: task.id,
        role: "coding",
        adapter: "mock",
        createWorktree: false,
      });
      expect(run.status).toBe("RUNNING");

      // Wait briefly for MockAdapter (default 50ms) to finish
      await new Promise((r) => setTimeout(r, 150));

      const finished = await client.call<AgentRunRecord>("run.status", {
        runId: run.id,
      });
      expect(finished.status).toBe("COMPLETED");
      expect(finished.exitCode).toBe(0);
    } finally {
      await supervisor.stop();
    }
  });
});
