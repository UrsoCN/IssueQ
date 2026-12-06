import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { SupervisorDaemon } from "@issueq/runtime";
import type { IntegrationRecord } from "@issueq/protocol";
import { createTestScope } from "../../../test/helpers.js";

const exec = promisify(execFile); const scope = createTestScope();
const hook = path.resolve(import.meta.dirname, "../../../examples/hooks/issueq-events.mjs");
describe("Harness event hook template", () => {
  it("returns a replayable sequence and QA context without writing a cursor", async () => {
    const repo = scope.tempDir("issueq-hooks-"); const { service } = scope.initWorkspace(repo);
    const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const since = service.events.getLatestSeq(); service.events.setCursor("hook", since);
    service.events.append({ type: "QA_FAILED", entityType: "qa", entityId: "Q", payload: { taskId: "T" } });
    const args = [hook, "--cwd", repo, "--since", String(since)];
    const read = async (values = args) => JSON.parse((await exec(process.execPath, values, { timeout: 5000 })).stdout);
    const first = await read(); expect(first.additionalContext).toContain("QA_FAILED"); expect(first.additionalContext).toContain("T");
    expect(await read()).toEqual(first);
    expect(await read([hook, "--cwd", repo, "--since", String(first.lastSeq)])).toMatchObject({ additionalContext: "" });
    expect(service.events.getCursor("hook")).toBe(since);
  });

  it("only prompts for candidates that are still awaiting approval", async () => {
    const repo = scope.tempDir("issueq-hook-approval-"); const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "T", title: "projection fixture" });
    const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const since = service.events.getLatestSeq();
    // A query-only fixture: the integration state machine is covered in Core/Runtime.
    for (const status of ["WAITING_APPROVAL", "APPROVED"] as const) {
      const record: IntegrationRecord = {
        id: status, taskId: "T", status, sourceCommit: "source", sourceRunId: null, sourceQaRunId: "Q",
        targetRef: "refs/heads/delivery", ciCommand: ["true"], timeoutMs: 1000, rootCommit: "root",
        executionInput: { taskId: "T", rootCommit: "root", dependencies: [], actionEdges: [], inputKey: "input" },
        specificationKey: "spec", graphKey: "graph", dependencyVersions: [], build: null, candidate: null,
        validation: null, approval: null, delivery: null, failure: null, createdAt: "now", updatedAt: "now",
      };
      service.db.prepare("INSERT INTO integrations(id, task_id, target_ref, source_commit, status, request_hash, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(record.id, "T", record.targetRef, record.sourceCommit, status, record.id, JSON.stringify(record), "now", "now");
      service.events.append({ type: "INTEGRATION_VALIDATED", entityType: "integration", entityId: record.id, payload: { status: "WAITING_APPROVAL" } });
    }
    const output = JSON.parse((await exec(process.execPath, [hook, "--cwd", repo, "--since", String(since)], { timeout: 5000 })).stdout);
    expect(output.additionalContext).toContain("integration WAITING_APPROVAL");
    expect(output.additionalContext).not.toContain("integration APPROVED");
  });

  it("fails without a success cursor when the input sequence is invalid", async () => {
    const repo = scope.tempDir("issueq-hook-invalid-"); scope.initWorkspace(repo);
    const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    await expect(exec(process.execPath, [hook, "--cwd", repo, "--since", "-1"], { timeout: 5000 })).rejects.toMatchObject({ code: 1, stdout: "" });
  });
});
