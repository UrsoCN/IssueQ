import { createTestScope } from "../../../test/helpers.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_UNIX_SOCKET_PATH_BYTES, resolveActiveSocketPath, resolveIssueQPaths } from "@issueq/core";

const scope = createTestScope();

function makeTempDir(): string {
  return scope.tempDir("issueq-core-test-");
}

describe("@issueq/core", () => {
  it("rolls back task creation and its event when event persistence fails", () => {
    const { service } = scope.initWorkspace(makeTempDir());
    const before = service.readEvents({ since: 0, limit: 100 }).events;
    service.db.exec(`CREATE TEMP TRIGGER reject_task_event BEFORE INSERT ON events
      WHEN NEW.type = 'TASK_CREATED' BEGIN SELECT RAISE(ABORT, 'injected event failure'); END`);

    expect(() => service.createTask({ id: "ROLLBACK", title: "Atomic create" })).toThrow("injected event failure");
    expect(service.listTasks()).toHaveLength(0);
    expect(service.readEvents({ since: 0, limit: 100 }).events).toEqual(before);

    service.db.exec("DROP TRIGGER reject_task_event");
    expect(service.createTask({ id: "ROLLBACK", title: "Retry atomic create" }).status).toBe("READY");
  });

  it("rolls back state, retry count and events when a transition cannot be persisted", () => {
    const { service } = scope.initWorkspace(makeTempDir());
    const task = service.createTask({ id: "ROLLBACK", title: "Atomic transition" });
    const before = service.readEvents({ since: 0, limit: 100 }).events;
    service.db.exec(`CREATE TEMP TRIGGER reject_transition_event BEFORE INSERT ON events
      WHEN NEW.type = 'TASK_STATE_CHANGED' BEGIN SELECT RAISE(ABORT, 'injected transition failure'); END`);

    expect(() => service.transitionTask(task.id, "ACTION_READY", { incrementRetry: true })).toThrow("injected transition failure");
    expect(service.getTask(task.id)).toEqual(task);
    expect(service.readEvents({ since: 0, limit: 100 }).events).toEqual(before);
  });

  it("persists tasks and append-only events with cursor advancement", () => {
    const dir = makeTempDir();
    const { service, alreadyInitialized } = scope.initWorkspace(dir);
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

  it("deduplicates events using idempotencyKey", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    const first = service.events.append({
      type: "TASK_UPDATED",
      entityType: "task",
      entityId: "TASK-idem",
      payload: { step: 1 },
      idempotencyKey: "idem-key-001",
    });
    const duplicate = service.events.append({
      type: "TASK_UPDATED",
      entityType: "task",
      entityId: "TASK-idem",
      payload: { step: 2 },
      idempotencyKey: "idem-key-001",
    });

    expect(duplicate.seq).toBe(first.seq);
    expect(duplicate.payload).toEqual({ step: 1 });

    const all = service.readEvents({ since: 0, limit: 20 });
    const matching = all.events.filter((e) => e.entityId === "TASK-idem");
    expect(matching).toHaveLength(1);

    service.close();
  });

  it("persists qa_runs migrations, transitions, and task retry state changes", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    const task = service.createTask({
      title: "Verify QA persistence",
      description: "QA lifecycle test",
      priority: 50,
      speculativeAllowed: true,
      acceptanceCriteria: ["tests pass"],
      initialStatus: "READY",
    });

    const run = service.createRunRecord({
      taskId: task.id,
      role: "qa",
      adapter: "mock",
    });

    const qa1 = service.createQARun({
      taskId: task.id,
      targetCommit: "a".repeat(40),
      agentRunId: run.id,
    });
    expect(qa1.status).toBe("QUEUED");
    expect(service.listActiveQARuns().map((q) => q.id)).toEqual([qa1.id]);

    const runningQa = service.transitionQARun(qa1.id, "RUNNING");
    expect(runningQa.status).toBe("RUNNING");

    const passedQa = service.transitionQARun(qa1.id, "PASSED", {
      summary: "All tests passed",
      reportPath: "/tmp/report.qa.json",
    });
    expect(passedQa.status).toBe("PASSED");
    expect(passedQa.reportPath).toBe("/tmp/report.qa.json");
    expect(service.listActiveQARuns()).toHaveLength(0);

    const stale = service.markTaskQARunsStale(task.id);
    expect(stale).toHaveLength(1);
    expect(stale[0]?.status).toBe("STALE");

    const qa2 = service.createQARun({
      taskId: task.id,
      targetCommit: "b".repeat(40),
    });
    const inc = service.transitionQARun(qa2.id, "INCONCLUSIVE", {
      summary: "Worker crashed",
    });
    expect(inc.status).toBe("INCONCLUSIVE");

    const events = service.readEvents({ since: 0, limit: 50 }).events;
    expect(events.map((e) => e.type)).toContain("QA_SCHEDULED");
    expect(events.map((e) => e.type)).toContain("QA_STARTED");
    expect(events.map((e) => e.type)).toContain("QA_PASSED");
    expect(events.map((e) => e.type)).toContain("QA_STALE");
    expect(events.map((e) => e.type)).toContain("QA_INCONCLUSIVE");

    service.close();
  });

  it("tracks run heartbeats and detects expired leases", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);
    const task = service.createTask({
      title: "Lease test",
      description: "",
      priority: 50,
      speculativeAllowed: true,
      acceptanceCriteria: [],
      initialStatus: "READY",
    });

    const run = service.createRunRecord({
      taskId: task.id,
      role: "coding",
      adapter: "mock",
    });
    service.transitionRun(run.id, "STARTING");
    const past = new Date(Date.now() - 5000).toISOString();
    service.transitionRun(run.id, "RUNNING", { leaseExpiresAt: past });

    expect(service.listExpiredLeaseRuns().map((r) => r.id)).toEqual([run.id]);

    const renewed = service.heartbeatRun(run.id, 60_000);
    expect(renewed.leaseExpiresAt).not.toBeNull();
    expect(service.listExpiredLeaseRuns()).toHaveLength(0);

    service.close();
  });

  it("falls back to a short tmpdir socket path when repo path exceeds 96 bytes", () => {
    const longRoot = path.join(
      os.tmpdir(),
      "a".repeat(50),
      "b".repeat(50),
      "issueq-long-repo",
    );
    const paths = resolveIssueQPaths(longRoot);
    expect(Buffer.byteLength(paths.socketPath, "utf8")).toBeLessThanOrEqual(
      MAX_UNIX_SOCKET_PATH_BYTES,
    );
    expect(paths.socketPath).toContain(os.tmpdir());

    const shortDir = makeTempDir();
    const shortPaths = resolveIssueQPaths(shortDir);
    fs.mkdirSync(shortPaths.stateDir, { recursive: true });
    fs.writeFileSync(
      shortPaths.pidPath,
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        socketPath: "/tmp/custom-issueq.sock",
      }),
      "utf8",
    );
    expect(resolveActiveSocketPath(shortDir)).toBe("/tmp/custom-issueq.sock");
  });
});
