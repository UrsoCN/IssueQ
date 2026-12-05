import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getHeadCommit, resolveRef, runGit } from "@issueq/git";
import { DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { AgentRunRecord, IntegrationRecord, QaSubmitOutput } from "@issueq/protocol";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
const targetRef = "refs/heads/issueq/integration";
const ciCommand = [process.execPath, "-e", "require('node:assert').ok(require('node:fs').existsSync('a.txt'))"];
async function fixture() {
  const repo = await createTestGitRepo(scope, "issueq-integration-", { "base.txt": "base\n" });
  const { service } = scope.initWorkspace(repo);
  const daemon = new SupervisorDaemon({ repoRoot: repo, killGraceMs: 50, heartbeatIntervalMs: 100, leaseCheckIntervalMs: 100 });
  scope.defer(() => daemon.stop()); await daemon.start();
  const client = DaemonClient.forRepo(repo);
  async function code(taskId: string, instructions: string, dependencies: string[] = []) {
    service.createTask({ id: taskId, title: taskId });
    for (const dependency of dependencies) service.addTaskDependency({ taskId, dependsOnTaskId: dependency, depStage: "action" });
    const run = await client.call<AgentRunRecord>("run.spawn", { taskId, adapter: "shell", instructions });
    await waitFor(() => service.getRun(run.id), record => record.status === "COMPLETED", 5000);
    const qa = await client.call<QaSubmitOutput>("qa.submit", { taskId, adapter: "mock" });
    await waitFor(() => service.getQARun(qa.qaRun.id), record => record.status === "PASSED", 5000);
    return service.getTask(taskId);
  }
  async function request(taskId: string, command = ciCommand, target = targetRef) {
    return client.call<IntegrationRecord>("integration.request", { taskId, targetRef: target, ciCommand: command });
  }
  async function ready(integrationId: string) {
    return waitFor(() => service.integrations.get(integrationId), record => ["WAITING_APPROVAL", "FAILED", "STALE"].includes(record.status), 5000, "candidate CI");
  }
  async function approve(record: IntegrationRecord) {
    return client.call<IntegrationRecord>("integration.approve", { integrationId: record.id, candidateCommit: record.candidate!.commit, validationId: record.validation!.id, approver: "reviewer" });
  }
  return { repo, service, daemon, client, code, request, ready, approve };
}

describe("isolated integration candidate pipeline", () => {
  it("retires reverse-requested downstream work only after same-target upstream delivery and supports multiple targets", async () => {
    const f = await fixture();
    await f.code("A", "echo a > a.txt; git add a.txt; git commit -m a");
    await f.code("B", "test -f a.txt; echo b > b.txt; git add b.txt; git commit -m b", ["A"]);
    const b = await f.request("B");
    expect(f.service.integrations.getPrerequisites(b.id).blockers).toHaveLength(1);
    const a = await f.ready((await f.request("A")).id); await f.approve(a);
    await waitFor(() => f.service.integrations.get(a.id), record => record.status === "DELIVERED");
    const checkedB = await f.ready(b.id); expect(checkedB.status).toBe("WAITING_APPROVAL");
    await f.approve(checkedB);
    await waitFor(() => f.service.integrations.get(b.id), record => record.status === "DELIVERED");
    for (const file of ["a.txt", "b.txt"]) expect((await runGit(f.repo, ["show", `${targetRef}:${file}`])).stdout).toBe(file[0]);
    const otherB = await f.request("B", ciCommand, "refs/heads/other");
    expect(f.service.integrations.get(otherB.id).status).toBe("QUEUED");
    const otherA = await f.ready((await f.request("A", ciCommand, "refs/heads/other")).id); await f.approve(otherA);
    await waitFor(() => f.service.integrations.get(otherA.id), record => record.status === "DELIVERED");
    const checkedOtherB = await f.ready(otherB.id); await f.approve(checkedOtherB);
    await waitFor(() => f.service.integrations.get(otherB.id), record => record.status === "DELIVERED");
    expect(f.service.getTask("A").status).toBe("DONE"); expect(f.service.getTask("B").status).toBe("DONE");
    expect(f.service.listSnapshots(200).filter(snapshot => snapshot.kind === "repository" && snapshot.manifest.metadata?.["integrationId"])).toHaveLength(4);
    expect(f.service.listSnapshots(200).every(snapshot => snapshot.refCount === 0)).toBe(true);
  });

  it("does not attribute an external equal target update to the engine without a receipt", async () => {
    const f = await fixture(); await f.code("A", "echo a > a.txt; git add a.txt; git commit -m a");
    const checked = await f.ready((await f.request("A")).id);
    await f.daemon.stop();
    f.service.integrations.approve({ integrationId: checked.id, candidateCommit: checked.candidate!.commit, validationId: checked.validation!.id, approver: "reviewer" });
    const intent = f.service.integrations.stageDelivery(checked.id, { checkoutPaths: [] });
    await runGit(f.repo, ["update-ref", targetRef, checked.candidate!.commit]);
    const restored = new SupervisorDaemon({ repoRoot: f.repo }); scope.defer(() => restored.stop()); await restored.start();
    await waitFor(() => f.service.integrations.get(checked.id), record => record.status === "STALE");
    expect(await resolveRef(f.repo, intent.receiptRef)).toBeNull();
    expect(f.service.getTask("A").status).toBe("INTEGRATING");
    expect(f.service.listSnapshots(100).filter(snapshot => snapshot.manifest.metadata?.["integrationId"] === checked.id && snapshot.kind === "repository")).toHaveLength(0);
  });

  it("builds and tests an exact candidate, delivers with a receipt, and leaves the main worktree untouched", async () => {
    const f = await fixture(); const root = await getHeadCommit(f.repo);
    await f.code("A", "echo a > a.txt; git add a.txt; git commit -m a");
    const requested = await f.request("A"); expect(requested.status).toBe("QUEUED");
    const checked = await f.ready(requested.id);
    expect(checked).toMatchObject({ status: "WAITING_APPROVAL", validation: { report: { verdict: "PASSED", details: { exitCode: 0 } } } });
    expect(f.service.getTask("A").status).toBe("INTEGRATING");
    expect(await resolveRef(f.repo, targetRef)).toBeNull();
    await f.approve(checked);
    const delivered = await waitFor(() => f.service.integrations.get(checked.id), record => record.status === "DELIVERED", 5000);
    expect(await resolveRef(f.repo, targetRef)).toBe(delivered.candidate!.commit);
    expect(await resolveRef(f.repo, delivered.delivery!.receiptRef)).toBe(delivered.candidate!.commit);
    expect(f.service.getTask("A").status).toBe("DONE");
    const measured = f.service.metrics.query({ taskId: "A" });
    expect(measured.tasks[0]!.deliveredMs).not.toBeNull();
    expect(measured.integrations.find(item => item.id === checked.id)).toMatchObject({ status: "DELIVERED", deliveredMs: expect.any(Number), stageMs: { ci: expect.any(Number), approval_wait: expect.any(Number) } });
    expect(await getHeadCommit(f.repo)).toBe(root); expect(fs.existsSync(path.join(f.repo, "a.txt"))).toBe(false);
    expect((await f.approve(delivered)).approval!.id).toBe(delivered.approval!.id);
  });

  it("preserves failed CI and rejects candidates whose validation changed tracked files", async () => {
    const f = await fixture(); await f.code("A", "echo a > a.txt; git add a.txt; git commit -m a");
    const failed = await f.ready((await f.request("A", [process.execPath, "-e", "process.exit(7)"])).id);
    expect(failed).toMatchObject({ status: "FAILED", validation: { report: { verdict: "FAILED", details: { exitCode: 7 } } } });
    await expect(f.approve(failed)).rejects.toThrow();
    const mutated = await f.ready((await f.request("A", [process.execPath, "-e", "require('node:fs').writeFileSync('a.txt','changed')"])).id);
    expect(mutated.validation!.report!.verdict).toBe("INCONCLUSIVE"); expect(mutated.status).toBe("FAILED");
    expect(await resolveRef(f.repo, targetRef)).toBeNull();
  });

  it("fails closed on conflicts, target movement and checked-out or dirty user workspaces", async () => {
    const f = await fixture(); const root = await getHeadCommit(f.repo);
    const a = await f.code("A", "echo a > base.txt; echo a > a.txt; git add .; git commit -m a");
    const other = await f.code("OTHER", "echo other > base.txt; git add base.txt; git commit -m other");
    await runGit(f.repo, ["update-ref", targetRef, other.headCommit!]);
    const conflict = await f.ready((await f.request("A")).id);
    expect(conflict).toMatchObject({ status: "FAILED", failure: { reason: "candidate_build_failed" } });
    expect(await resolveRef(f.repo, targetRef)).toBe(other.headCommit);
    await runGit(f.repo, ["update-ref", targetRef, root!]);
    const checked = await f.ready((await f.request("A")).id);
    await runGit(f.repo, ["update-ref", targetRef, other.headCommit!]);
    await expect(f.approve(checked)).rejects.toThrow("target");
    const branch = (await runGit(f.repo, ["symbolic-ref", "HEAD"])).stdout;
    const checkout = await f.ready((await f.request("A", ciCommand, branch)).id);
    expect(checkout.failure!.details["message"]).toContain("checked out");
    fs.writeFileSync(path.join(f.repo, "base.txt"), "user edit\n");
    await runGit(f.repo, ["update-ref", targetRef, root!]);
    const dirty = await f.ready((await f.request("A")).id);
    expect(dirty.failure!.details["message"]).toContain("clean");
    expect(fs.readFileSync(path.join(f.repo, "base.txt"), "utf8")).toBe("user edit\n");
    expect(await getHeadCommit(f.repo)).toBe(root); expect(a.headCommit).not.toBe(root);
  });
});
