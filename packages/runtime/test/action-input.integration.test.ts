import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getHeadCommit, runGit } from "@issueq/git";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { AgentRunRecord } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();

async function fixture() {
  const repo = await createTestGitRepo(scope, "issueq-input-", {
    "a.txt": "old A\n", "c.txt": "old C\n", "b.txt": "B\n",
  });
  const { service } = scope.initWorkspace(repo);
  const adapters = new AdapterRegistry();
  const controlled = new ControlledAdapter({
    prepManifestForTask: () => ({ read_set: [{ resourceUri: "b.txt", importance: "critical" }] }),
    onComplete: async (req) => {
      if (req.role === "prep") return;
      const contents = req.taskId === "B"
        ? fs.readFileSync(path.join(req.workspace, "a.txt"), "utf8") + fs.readFileSync(path.join(req.workspace, "c.txt"), "utf8")
        : `${req.role === "repair" ? "repaired" : "new"} ${req.taskId}\n`;
      fs.writeFileSync(path.join(req.workspace, `${req.taskId.toLowerCase()}.txt`), contents);
      await runGit(req.workspace, ["add", "."]);
      await runGit(req.workspace, ["commit", "-m", `${req.role} ${req.taskId}`]);
    },
  });
  adapters.register(controlled);
  const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  const client = DaemonClient.forRepo(repo);
  const spawn = (taskId: string, role: "coding" | "repair" = "coding") => client.call("run.spawn", { taskId, role });
  const completed = (taskId: string) => waitFor(() => service.getTask(taskId), (task) => task.status === "QA_PENDING");
  return { repo, service, controlled, client, spawn, completed };
}

describe("Action dependency inputs", () => {
  it.each([false, true])("uses both upstream commits after reverse completion (prepared=%s)", async (prepared) => {
    const { repo, service, controlled, client, spawn, completed } = await fixture();
    const originalHead = await getHeadCommit(repo);
    for (const id of ["A", "C", "B"]) service.createTask({ id, title: id });
    for (const id of ["A", "C"]) service.addTaskDependency({ taskId: "B", dependsOnTaskId: id, depStage: "action" });
    if (prepared) {
      await client.call("task.prepare", { taskId: "B" });
      await controlled.complete("B", "prep");
      await waitFor(() => service.getTask("B"), (task) => task.status === "WAITING_DEPENDENCY");
    }
    await spawn("A");
    await spawn("C");
    await controlled.complete("C");
    await completed("C");
    await controlled.complete("A");
    await completed("A");
    // A publication is last, but its branch does not contain C.
    if (prepared) await client.call("task.validate", { taskId: "B" });
    const run = await spawn("B");
    const req = controlled.requests.find((request) => request.runId === run.id)!;
    expect(fs.readFileSync(path.join(req.workspace, "a.txt"), "utf8")).toBe("new A\n");
    expect(fs.readFileSync(path.join(req.workspace, "c.txt"), "utf8")).toBe("new C\n");
    expect(run.baseSnapshotId).toBeTruthy();
    expect(service.getSnapshot(run.baseSnapshotId!).gitCommit).toBe(run.baseCommit);
    expect(service.getSnapshot(run.baseSnapshotId!).refCount).toBe(1);
    if (prepared) expect(service.getTaskPreparation("B")!.validatedSnapshotId).toBe(run.baseSnapshotId);
    await controlled.complete("B");
    const task = await completed("B");
    expect((await runGit(repo, ["show", `${task.headCommit}:b.txt`])).stdout).toBe("new A\nnew C");
    await waitFor(() => service.getSnapshot(run.baseSnapshotId!), (snapshot) => snapshot.refCount === 0);
    expect(await getHeadCommit(repo)).toBe(originalHead);
  });

  it("revalidates a queued plan after upstream repair and refuses stale Action", async () => {
    const { service, controlled, client, spawn, completed } = await fixture();
    service.createTask({ id: "A", title: "A" });
    service.createTask({ id: "B", title: "B" });
    service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A", depStage: "action" });
    await spawn("A");
    await controlled.complete("A");
    await completed("A");
    await client.call("task.prepare", { taskId: "B" });
    await controlled.complete("B", "prep");
    await waitFor(() => service.getTask("B"), (task) => task.status === "ACTION_READY");
    const prep = service.getTaskPreparation("B")!;
    service.recordPreparedManifest("B", prep.baseSnapshotId, { read_set: [{ resourceUri: "a.txt", importance: "critical" }] });
    service.transitionTask("A", "QA_FAILED");
    await spawn("A", "repair");
    await controlled.complete("A", "repair");
    await completed("A");
    await expect(spawn("B")).rejects.toMatchObject({ code: "INVALID_STATE_TRANSITION" });
    expect(service.getTask("B").status).toBe("REPREPARING");
    expect(controlled.requests.some((request) => request.taskId === "B" && request.role === "coding")).toBe(false);
  });

  it("blocks conflicting upstream combinations without starting a worker", async () => {
    const { repo, service, controlled, spawn, completed } = await fixture();
    for (const id of ["A", "C", "B"]) service.createTask({ id, title: id });
    for (const id of ["A", "C"]) service.addTaskDependency({ taskId: "B", dependsOnTaskId: id, depStage: "action" });
    await spawn("A");
    await spawn("C");
    const c = controlled.requests.find((request) => request.taskId === "C")!;
    fs.writeFileSync(path.join(c.workspace, "a.txt"), "conflicting A\n");
    await controlled.complete("C");
    await completed("C");
    await controlled.complete("A");
    await completed("A");
    await expect(spawn("B")).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(service.getTask("B").status).toBe("READY");
    expect(controlled.requests).toHaveLength(0);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("old A\n");
  });
});
