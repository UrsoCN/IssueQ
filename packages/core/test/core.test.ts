import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IssueQError } from "@issueq/protocol";
import {
  IssueQService,
  assertTaskTransition,
  canTransitionTask,
} from "@issueq/core";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-core-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@issueq/core", () => {
  it("enforces legal and illegal task state transitions", () => {
    expect(canTransitionTask("READY", "ACTION_READY")).toBe(true);
    expect(canTransitionTask("READY", "PREPARING")).toBe(true);
    expect(canTransitionTask("DONE", "EXECUTING")).toBe(false);
    expect(() => assertTaskTransition("BACKLOG", "DONE")).toThrow(IssueQError);
  });

  it("persists tasks and append-only events with cursor advancement", () => {
    const dir = makeTempDir();
    const { service, alreadyInitialized } = IssueQService.initWorkspace(dir);
    expect(alreadyInitialized).toBe(false);

    const t1 = service.createTask({
      title: "Build task scheduler",
      description: "Implement DAG scheduler",
      priority: 80,
      speculativeAllowed: true,
      acceptanceCriteria: ["DAG cycle check"],
      initialStatus: "READY",
    });

    const updated = service.updateTask({
      taskId: t1.id,
      status: "ACTION_READY",
    });
    expect(updated.status).toBe("ACTION_READY");

    const batch1 = service.readEvents({ cursor: "main-agent", limit: 10 });
    expect(batch1.events.map((e) => e.type)).toEqual([
      "WORKFLOW_INITIALIZED",
      "TASK_CREATED",
      "TASK_STATE_CHANGED",
    ]);

    const batch2 = service.readEvents({ cursor: "main-agent", limit: 10 });
    expect(batch2.events).toHaveLength(0);
    expect(batch2.lastSeq).toBe(batch1.lastSeq);

    service.close();
  });
});
