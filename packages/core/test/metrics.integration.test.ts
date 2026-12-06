import { describe, expect, it, vi } from "vitest";
import { IssueQService } from "@issueq/core";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
describe("durable workflow measurements", () => {
  it.each(["FAILED", "STALE", "WAITING_APPROVAL"])("uses validation status %s to stop or continue approval timing", status => {
    const { service } = scope.initWorkspace(scope.tempDir("issueq-metrics-ci-"));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
      service.createTask({ id: "T", title: "T" });
      // The metric projection consumes durable event/row evidence, not candidate creation.
      service.db.prepare(`INSERT INTO integrations(id,task_id,target_ref,source_commit,status,request_hash,record_json,created_at,updated_at)
        VALUES ('I','T','refs/heads/test','commit',?,'hash','{}',?,?)`).run(status, new Date().toISOString(), new Date().toISOString());
      vi.setSystemTime(new Date("2026-12-06T00:00:00.010Z"));
      service.events.append({ type: "INTEGRATION_CANDIDATE_PUBLISHED", entityType: "integration", entityId: "I", payload: {} });
      vi.setSystemTime(new Date("2026-12-06T00:00:00.030Z"));
      service.events.append({ type: "INTEGRATION_VALIDATED", entityType: "integration", entityId: "I", payload: { status } });
      vi.setSystemTime(new Date("2026-12-06T00:00:01Z"));
      const first = service.metrics.query().integrations[0]!;
      expect(first.stageMs["ci"]).toBe(20);
      expect(first.stageMs["approval_wait"] ?? 0).toBe(status === "WAITING_APPROVAL" ? 970 : 0);
      vi.setSystemTime(new Date("2026-12-06T00:00:02Z"));
      const second = service.metrics.query().integrations[0]!;
      if (status !== "WAITING_APPROVAL") expect(second.stageMs).toEqual(first.stageMs);
      else expect(second.stageMs["approval_wait"]).toBe(1970);
    } finally { vi.useRealTimers(); }
  });

  it("reconstructs phase timings and reported usage without treating missing telemetry as zero", () => {
    const repo = scope.tempDir("issueq-metrics-"); const { service } = scope.initWorkspace(repo);
    vi.useFakeTimers({ toFake: ["Date"] });
    const origin = new Date("2026-12-06T00:00:00Z").getTime();
    const at = (ms: number) => vi.setSystemTime(origin + ms);
    try {
      at(0); service.createTask({ id: "T", title: "T" });
      at(10); service.transitionTask("T", "PREPARING");
      const prep = service.createRunRecord({ taskId: "T", role: "prep", adapter: "mock" });
      service.transitionRun(prep.id, "STARTING"); service.transitionRun(prep.id, "RUNNING");
      at(30); service.transitionRun(prep.id, "COMPLETED", { resultJson: { tokenUsage: { input: 100, output: 50 }, costUsd: 0.012 } });
      service.transitionTask("T", "PREPARED");
      service.events.append({ type: "PREPARATION_COMPLETED", entityType: "task", entityId: "T", payload: { artifactCount: 2, reusedArtifactCount: 1 } });
      at(40); service.transitionTask("T", "VALIDATING");
      at(45); service.transitionTask("T", "ACTION_READY");
      const coding = service.createRunRecord({ taskId: "T", role: "coding", adapter: "mock" });
      service.transitionRun(coding.id, "STARTING"); service.transitionRun(coding.id, "RUNNING"); service.transitionTask("T", "EXECUTING");
      at(75); service.transitionRun(coding.id, "CANCELLED"); service.transitionTask("T", "BLOCKED");
      service.metrics.sampleResources({ worktrees: 3, artifactBytes: 200 });
      service.metrics.sampleResources({ worktrees: 3, artifactBytes: 200 });
      at(85);
      const seq = service.events.getLatestSeq();
      const result = service.metrics.query({ taskId: "T" });
      expect(result.tasks[0]).toMatchObject({ taskId: "T", stateMs: { READY: 10, PREPARING: 20, PREPARED: 10, VALIDATING: 5, EXECUTING: 30, BLOCKED: 10 }, deliveredMs: null });
      expect(result.runs.find(run => run.id === prep.id)).toMatchObject({ executionMs: 20, tokenUsage: { input: 100, output: 50 }, costUsd: 0.012 });
      expect(result.totals).toMatchObject({ runs: 2, completed: 1, cancelled: 1, inputTokens: 100, outputTokens: 50, usageReportedRuns: 1, usageMissingRuns: 1, reportedCostUsd: 0.012, costMissingRuns: 1, artifactsCreated: 2, artifactsReused: 1 });
      expect(result.peaks).toMatchObject({ trackedRuns: 1, sampledWorktrees: 3, sampledArtifactBytes: 200, resourceSamples: 1, resourceScope: "repository" });
      expect(service.events.getLatestSeq()).toBe(seq);
      const readOnly = IssueQService.open(repo, { readonly: true });
      try { expect(readOnly.metrics.query({ taskId: "T" })).toEqual(result); } finally { readOnly.close(); }
    } finally { vi.useRealTimers(); }
  });

  it("uses actual delivery evidence for end-to-end time and preserves late recovery usage once", () => {
    const repo = scope.tempDir("issueq-metrics-delivery-"); const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "T", title: "T" });
    const run = service.createRunRecord({ taskId: "T", role: "planner", adapter: "mock" });
    service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "observed", resultJson: { tokenUsage: { input: 0, output: 0 }, costUsd: 0 } });
    service.applyRunFinalization(run.id); service.applyRunFinalization(run.id);
    service.events.append({ type: "INTEGRATION_DELIVERED", entityType: "integration", entityId: "I", payload: { taskId: "T" } });
    const result = service.metrics.query({ taskId: "T" });
    expect(result.totals).toMatchObject({ runs: 1, inputTokens: 0, outputTokens: 0, usageMissingRuns: 0, reportedCostUsd: 0, costMissingRuns: 0 });
    expect(result.tasks[0]!.deliveredMs).not.toBeNull();
    expect(service.metrics.query().totals.completed).toBe(1);
    expect(() => service.metrics.query({ taskId: "missing" })).toThrow("Task not found");
  });

  it("rejects invalid resource measurements and excludes invalid persisted token/cost values", () => {
    const repo = scope.tempDir("issueq-metrics-invalid-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    const run = service.createRunRecord({ taskId: "T", role: "planner", adapter: "mock" }); service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
    service.transitionRun(run.id, "COMPLETED", { resultJson: { tokenUsage: { input: -1, output: 2 }, costUsd: -1 } });
    expect(() => service.metrics.sampleResources({ worktrees: -1, artifactBytes: 0 })).toThrow();
    expect(service.metrics.query().totals).toMatchObject({ inputTokens: null, outputTokens: null, reportedCostUsd: null, usageMissingRuns: 1, costMissingRuns: 1 });
  });

  it("claims the SQLite writer before sampling so a competing writer cannot invalidate its read snapshot", () => {
    const repo = scope.tempDir("issueq-metrics-race-"); const { service } = scope.initWorkspace(repo);
    const peer = IssueQService.open(repo); scope.defer(() => peer.close()); peer.db.pragma("busy_timeout = 1");
    const append = service.events.append.bind(service.events);
    const spy = vi.spyOn(service.events, "append").mockImplementation(input => {
      try { peer.events.append({ type: "RESOURCE_USAGE_SAMPLED", entityType: "workflow", entityId: "peer", payload: { worktrees: 1 } }); }
      catch (error) { expect((error as { code: string }).code).toBe("SQLITE_BUSY"); }
      return append(input);
    });
    try { expect(() => service.metrics.sampleResources({ worktrees: 2 })).not.toThrow(); }
    finally { spy.mockRestore(); }
    expect(service.metrics.query().peaks.sampledWorktrees).toBe(2);
  });

  it("retains reported usage when result capture fails or a cancellation decision has already won", () => {
    const repo = scope.tempDir("issueq-metrics-finalization-"); const { service } = scope.initWorkspace(repo); service.createTask({ id: "T", title: "T" });
    for (const [index, cancelled] of [false, true].entries()) {
      const run = service.createRunRecord({ taskId: "T", role: "planner", adapter: "mock" }); service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
      if (cancelled) service.finishInterruptedRun(run.id, "CANCELLED", "cancelled", "user_cancelled");
      service.stageRunFinalization({ runId: run.id, status: "COMPLETED", capturePending: true, summary: "measured exit", resultJson: { tokenUsage: { input: 10, output: 2 }, costUsd: 0.003 } });
      if (!cancelled) service.finishInterruptedRun(run.id, "FAILED", "bad report", "capture_failed", { resultJson: { error: { message: "bad report" } } });
      service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "late duplicate", resultJson: { tokenUsage: { input: 10, output: 2 }, costUsd: 0.003 } });
      const totals = service.metrics.query().totals;
      expect(totals.inputTokens).toBe((index + 1) * 10); expect(totals.reportedCostUsd).toBeCloseTo((index + 1) * 0.003);
      expect(service.getRun(run.id).status).toBe(cancelled ? "CANCELLED" : "FAILED");
    }
  });
});
