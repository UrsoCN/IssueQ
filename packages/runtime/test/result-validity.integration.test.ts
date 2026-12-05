import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getHeadCommit, runGit } from "@issueq/git";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { AgentRunRecord, TaskRecord } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
async function fixture() {
  const repo = await createTestGitRepo(scope, "issueq-result-validity-", { "a.txt": "old\n" });
  const { service } = scope.initWorkspace(repo);
  let revision = 0;
  const worker = new ControlledAdapter({ onComplete: async req => {
    if (req.role === "qa") {
      fs.writeFileSync(req.env!["ISSUEQ_QA_REPORT_PATH"]!, JSON.stringify({ verdict: "PASSED", summary: "Verified" }));
      return;
    }
    if (req.role === "prep") return;
    const content = req.taskId === "A" ? `revision ${++revision}\n` : fs.readFileSync(path.join(req.workspace, "a.txt"), "utf8");
    const file = `${req.taskId.toLowerCase()}.txt`;
    fs.writeFileSync(path.join(req.workspace, file), content);
    await runGit(req.workspace, ["add", file]);
    await runGit(req.workspace, ["commit", "-m", `${req.role} ${req.taskId}`]);
  } });
  const adapters = new AdapterRegistry(); adapters.register(worker);
  const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, leaseCheckIntervalMs: 30_000, scheduler: { enabled: false } });
  scope.defer(() => daemon.stop()); await daemon.start();
  for (const id of ["A", "B", "C", "D"]) service.createTask({ id, title: id });
  service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A" });
  service.addTaskDependency({ taskId: "C", dependsOnTaskId: "B" });
  const client = DaemonClient.forRepo(repo);
  const spawn = (taskId: string, role = "coding") => client.call<AgentRunRecord>("run.spawn", { taskId, role });
  const finish = async (taskId: string, role: "coding" | "repair" = "coding") => {
    await worker.complete(taskId, role);
    return waitFor(() => service.getTask(taskId), task => task.status === "QA_PENDING");
  };
  await spawn("A"); await finish("A");
  return { repo, service, client, worker, daemon, adapters, spawn, finish };
}

describe("dependent execution result validity", () => {
  it("invalidates completed and executing descendants and never publishes a late obsolete result", async () => {
    const { service, client, worker, spawn, finish } = await fixture();
    const b = await spawn("B"); await finish("B");
    const qa = await client.call<{ qaRun: { id: string } }>("qa.submit", { taskId: "B" });
    await worker.complete("B", "qa");
    await waitFor(() => service.getTask("B"), task => task.status === "QA_PASSED");
    const c = await spawn("C");
    service.transitionTask("A", "QA_FAILED");
    await spawn("A", "repair"); await finish("A", "repair");
    expect(service.getTask("B")).toMatchObject({ status: "BLOCKED", result: { valid: false, reason: "upstream_commit_changed" } });
    expect(service.getTask("C")).toMatchObject({ status: "BLOCKED", result: { valid: false } });
    expect(service.getRun(b.id)).toMatchObject({ inputValid: false, inputVersions: { dependencies: [{ taskId: "A" }] } });
    expect(service.getQARun(qa.qaRun.id).status).toBe("STALE");
    await expect(client.call("qa.submit", { taskId: "B" })).rejects.toMatchObject({ code: "DEPENDENCY_UNSATISFIED" });
    await expect(client.call("task.update", { taskId: "B", status: "QA_PASSED" })).rejects.toMatchObject({ code: "DEPENDENCY_UNSATISFIED" });
    await worker.complete("C");
    await waitFor(() => service.getRun(c.id), run => run.status === "COMPLETED");
    expect(service.getTask("C").headCommit).toBeNull();
    expect(service.getTask("C").status).toBe("BLOCKED");
    expect(service.listCompletionBuffer().filter(entry => [b.id, c.id].includes(entry.runId))).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: c.id, resultValid: false }), expect.objectContaining({ runId: b.id, resultValid: false }),
    ]));
  });

  it("invalidates edge changes and explicitly redoes against current inputs without old result or Prep reuse", async () => {
    const { repo, service, client, worker, spawn, finish } = await fixture();
    await client.call("task.prepare", { taskId: "B" }); await worker.complete("B", "prep");
    await waitFor(() => service.getTask("B"), task => task.status === "ACTION_READY");
    const original = await spawn("B"); await finish("B");
    await client.call("task.dep.remove", { taskId: "B", dependsOnTaskId: "A", depStage: "action" });
    expect(service.getTask("B")).toMatchObject({ status: "BLOCKED", result: { valid: false, reason: "dependency_edges_changed" } });
    const redo = await client.call<TaskRecord>("task.redo", { taskId: "B" });
    expect(redo).toMatchObject({ status: "READY", headCommit: null, currentQaRunId: null, result: { valid: true, runId: null } });
    expect(service.getTaskPreparation("B")).toBeNull();
    const fresh = await spawn("B"); await finish("B");
    expect(fresh.baseCommit).toBe(await getHeadCommit(repo));
    expect(service.listCompletionBuffer().find(entry => entry.runId === original.id)?.resultValid).toBe(false);
    expect(service.listCompletionBuffer().find(entry => entry.runId === fresh.id)?.resultValid).toBe(true);
    expect(service.getTask("B").result?.runId).toBe(fresh.id);
  });

  it("cancels invalidated workers and requires them to stop before redo", async () => {
    const { service, client, spawn, finish, worker } = await fixture();
    const b = await spawn("B");
    await client.call("task.dep.add", { taskId: "B", dependsOnTaskId: "D" });
    expect(service.getTask("B").status).toBe("BLOCKED");
    await expect(client.call("task.redo", { taskId: "B" })).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });
    await client.call("scheduler.tick");
    await waitFor(() => service.getRun(b.id), run => run.status === "CANCELLED");
    expect(worker.requests.some(req => req.runId === b.id)).toBe(false);
    expect(service.getTask("B").automation?.paused).toBe(false);
    await finish("D");
    await client.call("task.redo", { taskId: "B" });
    await spawn("B"); await finish("B");
    expect(service.getTask("B").result?.valid).toBe(true);
  });

  it("preserves invalidation across restarts and rejects stale Repair and integration shortcuts", async () => {
    const { repo, service, client, spawn, finish, daemon, adapters } = await fixture();
    await spawn("B"); await finish("B");
    const old = service.getTask("B").headCommit;
    await client.call("task.update", { taskId: "A", headCommit: await getHeadCommit(repo) });
    await daemon.stop();
    const reopened = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
    scope.defer(() => reopened.stop()); await reopened.start();
    expect(service.getTask("B")).toMatchObject({ status: "BLOCKED", headCommit: old, result: { valid: false } });
    await expect(client.call("run.spawn", { taskId: "B", role: "repair" })).rejects.toMatchObject({ code: "DEPENDENCY_UNSATISFIED" });
    await expect(client.call("task.update", { taskId: "B", status: "DONE" })).rejects.toMatchObject({ code: "DEPENDENCY_UNSATISFIED" });
    await client.call("task.automation", { taskId: "B", operation: "reset" });
    expect(service.getTask("B").status).toBe("BLOCKED");
  });
});
