import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IssueQError } from "@issueq/protocol";
import {
  IssueQService,
  MAX_UNIX_SOCKET_PATH_BYTES,
  assertAgentRunTransition,
  assertQARunTransition,
  assertTaskTransition,
  canTransitionAgentRun,
  canTransitionQARun,
  canTransitionTask,
  isTerminalAgentRunStatus,
  isTerminalQARunStatus,
  isTerminalTaskStatus,
  resolveActiveSocketPath,
  resolveIssueQPaths,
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
    expect(isTerminalTaskStatus("DONE")).toBe(true);
    expect(isTerminalTaskStatus("EXECUTING")).toBe(false);
    expect(() => assertTaskTransition("BACKLOG", "DONE")).toThrow(IssueQError);
  });

  it("enforces legal and illegal AgentRun state transitions", () => {
    expect(canTransitionAgentRun("CREATED", "STARTING")).toBe(true);
    expect(canTransitionAgentRun("STARTING", "RUNNING")).toBe(true);
    expect(canTransitionAgentRun("RUNNING", "COMPLETED")).toBe(true);
    expect(canTransitionAgentRun("RUNNING", "TIMEOUT")).toBe(true);
    expect(canTransitionAgentRun("RUNNING", "CANCELLED")).toBe(true);
    expect(canTransitionAgentRun("COMPLETED", "RUNNING")).toBe(false);
    expect(canTransitionAgentRun("TIMEOUT", "COMPLETED")).toBe(false);

    expect(isTerminalAgentRunStatus("COMPLETED")).toBe(true);
    expect(isTerminalAgentRunStatus("TIMEOUT")).toBe(true);
    expect(isTerminalAgentRunStatus("RUNNING")).toBe(false);

    expect(() => assertAgentRunTransition("FAILED", "RUNNING")).toThrow(
      IssueQError,
    );
    expect(() => assertAgentRunTransition("CREATED", "COMPLETED")).toThrow(
      IssueQError,
    );
  });

  it("enforces legal and illegal QARun state transitions", () => {
    expect(canTransitionQARun("QUEUED", "RUNNING")).toBe(true);
    expect(canTransitionQARun("QUEUED", "INCONCLUSIVE")).toBe(true);
    expect(canTransitionQARun("RUNNING", "PASSED")).toBe(true);
    expect(canTransitionQARun("RUNNING", "FAILED")).toBe(true);
    expect(canTransitionQARun("RUNNING", "INCONCLUSIVE")).toBe(true);
    expect(canTransitionQARun("PASSED", "STALE")).toBe(true);
    expect(canTransitionQARun("FAILED", "STALE")).toBe(true);
    expect(canTransitionQARun("STALE", "RUNNING")).toBe(false);
    expect(canTransitionQARun("PASSED", "FAILED")).toBe(false);

    expect(isTerminalQARunStatus("PASSED")).toBe(true);
    expect(isTerminalQARunStatus("STALE")).toBe(true);
    expect(isTerminalQARunStatus("RUNNING")).toBe(false);

    expect(() => assertQARunTransition("STALE", "PASSED")).toThrow(IssueQError);
    expect(() => assertQARunTransition("QUEUED", "PASSED")).toThrow(IssueQError);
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

  it("deduplicates events using idempotencyKey", () => {
    const dir = makeTempDir();
    const { service } = IssueQService.initWorkspace(dir);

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
    const { service } = IssueQService.initWorkspace(dir);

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
    const { service } = IssueQService.initWorkspace(dir);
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
