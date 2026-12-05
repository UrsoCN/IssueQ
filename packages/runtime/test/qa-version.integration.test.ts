import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getHeadCommit, runGit } from "@issueq/git";
import { AdapterRegistry, DaemonClient, ShellAdapter, SupervisorDaemon } from "@issueq/runtime";
import type { QaSubmitOutput } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();

async function fixture(oldVerdict = "FAILED") {
  const repo = await createTestGitRepo(scope, "issueq-qa-version-", { "a.txt": "old\n" });
  const old = (await getHeadCommit(repo))!;
  fs.writeFileSync(path.join(repo, "a.txt"), "current\n");
  await runGit(repo, ["add", "a.txt"]);
  await runGit(repo, ["commit", "-m", "current version"]);
  const current = (await getHeadCommit(repo))!;
  const { service } = scope.initWorkspace(repo);
  service.createTask({ id: "A", title: "A" });
  service.transitionTask("A", "ACTION_READY");
  service.transitionTask("A", "EXECUTING");
  service.transitionTask("A", "QA_PENDING", { headCommit: current });
  const coding = service.createRunRecord({ taskId: "A", role: "coding", adapter: "mock" });
  service.transitionRun(coding.id, "STARTING");
  service.transitionRun(coding.id, "RUNNING");
  service.transitionRun(coding.id, "COMPLETED", { outputCommit: current });
  service.recordCompletion({ taskId: "A", runId: coding.id, baseCommit: old, outputCommit: current, qaStatus: "PENDING" });
  const controlled = new ControlledAdapter({ onComplete: async (req) => {
    if (req.role === "repair") {
      fs.writeFileSync(path.join(req.workspace, "a.txt"), "repaired\n");
      await runGit(req.workspace, ["add", "a.txt"]);
      await runGit(req.workspace, ["commit", "-m", "repair"]);
    }
    const reportPath = req.env?.["ISSUEQ_QA_REPORT_PATH"];
    if (reportPath) fs.writeFileSync(reportPath, JSON.stringify({ verdict: req.baseCommit === old ? oldVerdict : "PASSED", summary: "verified" }));
  } });
  const adapters = new AdapterRegistry();
  adapters.register(controlled);
  adapters.register(new ShellAdapter());
  const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  const client = DaemonClient.forRepo(repo);
  const submit = (targetCommit: string) => client.call<QaSubmitOutput>("qa.submit", { taskId: "A", targetCommit });
  const settled = (runId: string) => waitFor(() => service.getRun(runId), (run) => run.status === "COMPLETED");
  return { service, controlled, submit, settled, current, old, client };
}

describe("QA commit and attempt binding", () => {
  it("marks QA and Completion stale when acceptance criteria change during QA, then permits a fresh attempt", async () => {
    const { service, controlled, submit, settled, current } = await fixture();
    const first = await submit(current);
    service.updateTask({ taskId: "A", acceptanceCriteria: ["new requirement"] });
    await controlled.complete("A", "qa"); await settled(first.agentRun.id);
    expect(service.getQARun(first.qaRun.id)).toMatchObject({ status: "STALE", reportedVerdict: "PASSED" });
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("STALE");
    expect(service.getTask("A").status).toBe("QA_PENDING");
    const next = await submit(current);
    await controlled.complete("A", "qa"); await settled(next.agentRun.id);
    expect(service.getTask("A").status).toBe("QA_PASSED");
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("PASSED");
  });
  it.each(["PASSED", "FAILED"])("does not let old-commit %s affect the current commit", async (verdict) => {
    const { service, controlled, submit, settled, old } = await fixture(verdict);
    const historical = await submit(old);
    await controlled.complete("A", "qa");
    await settled(historical.agentRun.id);
    expect(service.getQARun(historical.qaRun.id).status).toBe("STALE");
    expect(service.getQARun(historical.qaRun.id).reportedVerdict).toBe(verdict);
    expect(service.getTask("A").status).toBe("QA_PENDING");
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("PENDING");
  });

  it("does not let a superseded same-commit attempt overwrite a newer pending attempt", async () => {
    const { service, controlled, submit, settled, current } = await fixture();
    const first = await submit(current);
    const second = service.createQARun({ taskId: "A", targetCommit: current });
    await controlled.complete("A", "qa");
    await settled(first.agentRun.id);
    expect(service.getQARun(first.qaRun.id).status).toBe("STALE");
    expect(service.getQARun(second.id).status).toBe("QUEUED");
    expect(service.getTask("A").status).toBe("QA_PENDING");
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("QUEUED");
  });

  it("keeps current Task and Completion verdict after a historical QA returns later", async () => {
    const { service, controlled, submit, settled, current, old } = await fixture();
    const latest = await submit(current);
    const historical = await submit(old);
    await controlled.complete("A", "qa");
    await settled(latest.agentRun.id);
    expect(service.getTask("A").status).toBe("QA_PASSED");
    await controlled.complete("A", "qa");
    await settled(historical.agentRun.id);
    expect(service.getQARun(historical.qaRun.id).status).toBe("STALE");
    expect(service.getTask("A").status).toBe("QA_PASSED");
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("PASSED");
  });

  it("keeps a newer same-commit failure when an earlier attempt reports PASS later", async () => {
    const { service, controlled, submit, settled, current } = await fixture();
    const first = await submit(current);
    const second = service.createQARun({ taskId: "A", targetCommit: current });
    service.transitionQARun(second.id, "RUNNING");
    service.completeQARun(second.id, { verdict: "FAILED", summary: "current failure" });
    await controlled.complete("A", "qa");
    await settled(first.agentRun.id);
    expect(service.getTask("A").status).toBe("QA_FAILED");
    expect(service.listCompletionBuffer()[0]!.qaStatus).toBe("FAILED");
    expect(service.getQARun(first.qaRun.id).status).toBe("STALE");
    expect(service.completeQARun(second.id, { verdict: "PASSED", summary: "duplicate callback" }).reportedVerdict).toBe("FAILED");
  });

  it("does not apply old QA after Repair publishes a new head", async () => {
    const { service, controlled, submit, settled, current, client } = await fixture();
    const first = await submit(current);
    service.transitionTask("A", "QA_FAILED");
    await client.call("run.spawn", { taskId: "A", role: "repair" });
    await controlled.complete("A", "repair");
    await waitFor(() => service.getTask("A"), (task) => task.status === "QA_PENDING" && task.headCommit !== current);
    await controlled.complete("A", "qa");
    await settled(first.agentRun.id);
    expect(service.getQARun(first.qaRun.id)).toMatchObject({ status: "STALE", reportedVerdict: "PASSED" });
    expect(service.getTask("A").status).toBe("QA_PENDING");
    const head = service.getTask("A").headCommit;
    expect(service.listCompletionBuffer().find((entry) => entry.outputCommit === head)!.qaStatus).toBe("PENDING");
  });

  it.each([{ verdict: "PASSED", exit: 7 }, { verdict: "FAILED", exit: 0 }])("uses valid structured $verdict despite worker exit $exit", async ({ verdict, exit }) => {
    const { service, client } = await fixture();
    const instructions = `node -e 'require("node:fs").writeFileSync(process.env.ISSUEQ_QA_REPORT_PATH, JSON.stringify({verdict: "${verdict}"})); process.exit(${exit})'`;
    const qa = await client.call<QaSubmitOutput>("qa.submit", { taskId: "A", adapter: "shell", targetCommit: "HEAD", instructions });
    await waitFor(() => service.getQARun(qa.qaRun.id), (record) => record.status === verdict);
    expect(service.getTask("A").status).toBe(verdict === "PASSED" ? "QA_PASSED" : "QA_FAILED");
    expect(service.getRun(qa.agentRun.id).status).toBe(exit === 0 ? "COMPLETED" : "FAILED");
  });
});
