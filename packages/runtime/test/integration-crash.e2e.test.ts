import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DaemonClient, SupervisorDaemon, terminateProcessTree } from "@issueq/runtime";
import { WorktreeManager, getHeadCommit, resolveRef, runGit } from "@issueq/git";
import type { IntegrationRecord } from "@issueq/protocol";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
const runtimeModule = new URL("../dist/index.js", import.meta.url).href;
const coreModule = new URL("../../core/dist/index.js", import.meta.url).href;
describe("receipt-backed integration SIGKILL recovery", () => {
  it.each(["ci-exit", "intent", "receipt", "projection"])("recovers the %s window exactly once", async point => {
    const repo = await createTestGitRepo(scope, "issueq-integration-crash-");
    const { service } = scope.initWorkspace(repo); const root = (await getHeadCommit(repo))!;
    const controls = scope.tempDir("issueq-integration-control-");
    const manager = new WorktreeManager(repo, controls);
    const source = await manager.create({ name: "source", baseRef: root });
    scope.defer(() => manager.remove(source.path, { force: true }));
    fs.writeFileSync(path.join(source.path, "a.txt"), "a\n"); await runGit(source.path, ["add", "a.txt"]); await runGit(source.path, ["commit", "-m", "source"]);
    const sourceCommit = (await getHeadCommit(source.path))!;
    service.createTask({ id: "A", title: "A" });
    const run = service.createRunRecord({ taskId: "A", role: "coding", adapter: "mock" }); service.bindRunInput(run.id, root);
    service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
    service.transitionTask("A", "ACTION_READY"); service.transitionTask("A", "EXECUTING");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", outputCommit: sourceCommit, summary: "source" }); service.applyRunFinalization(run.id);
    const qa = service.createQARun({ taskId: "A", targetCommit: sourceCommit }); service.transitionQARun(qa.id, "RUNNING"); service.completeQARun(qa.id, { verdict: "PASSED", summary: "verified" });
    const ready = path.join(controls, "ready"); const checkpoint = path.join(controls, "checkpoint");
    const script = path.join(controls, "daemon.mjs");
    fs.writeFileSync(script, `
      import fs from "node:fs";
      import { SupervisorDaemon } from ${JSON.stringify(runtimeModule)};
      import { IntegrationStore, IssueQService } from ${JSON.stringify(coreModule)};
      const point = ${JSON.stringify(point)};
      const crash = () => { fs.writeFileSync(${JSON.stringify(checkpoint)}, "crashed"); process.kill(process.pid, "SIGKILL"); };
      if (point === "intent") {
        const original = IntegrationStore.prototype.stageDelivery;
        IntegrationStore.prototype.stageDelivery = function(...args) { const result = original.apply(this, args); crash(); return result; };
      }
      if (point === "receipt") {
        const original = IntegrationStore.prototype.applyDelivery;
        IntegrationStore.prototype.applyDelivery = function(...args) { crash(); return original.apply(this, args); };
      }
      if (point === "projection") {
        const original = IssueQService.prototype.transitionTask;
        IssueQService.prototype.transitionTask = function(id, status, options) { const result = original.call(this, id, status, options); if (status === "DONE") crash(); return result; };
      }
      const daemon = new SupervisorDaemon({ repoRoot: ${JSON.stringify(repo)}, leaseCheckIntervalMs: 100 });
      if (point === "ci-exit") {
        const original = daemon.completeRun.bind(daemon);
        daemon.completeRun = async function(entry, result) { if (entry.role === "integrator") crash(); return original(entry, result); };
      }
      await daemon.start(); fs.writeFileSync(${JSON.stringify(ready)}, "ready");
    `);
    const child = spawn(process.execPath, [script], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = ""; child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
    scope.defer(async () => { if (child.pid) await terminateProcessTree(child.pid, { preferProcessGroup: false, graceMs: 100 }); });
    await waitFor(() => fs.existsSync(ready), Boolean, 5000, `daemon readiness: ${stderr}`);
    const client = DaemonClient.forRepo(repo);
    const requested = await client.call<IntegrationRecord>("integration.request", { taskId: "A", ciCommand: [process.execPath, "-e", "process.exit(0)"] });
    if (point !== "ci-exit") {
      const checked = await waitFor(() => service.integrations.get(requested.id), record => record.status === "WAITING_APPROVAL", 5000);
      await client.call("integration.approve", { integrationId: checked.id, candidateCommit: checked.candidate!.commit, validationId: checked.validation!.id, approver: "reviewer" }, 1000).catch(() => {});
    }
    await waitFor(() => fs.existsSync(checkpoint), Boolean, 5000, `crash checkpoint: ${stderr}`);
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, Boolean);
    expect(service.getTask("A").status).toBe("INTEGRATING");
    const restored = new SupervisorDaemon({ repoRoot: repo }); scope.defer(() => restored.stop()); await restored.start();
    if (point === "ci-exit") {
      const checked = await waitFor(() => service.integrations.get(requested.id), record => record.status === "WAITING_APPROVAL");
      expect(checked.validation!.report!.verdict).toBe("PASSED"); expect(await resolveRef(repo, checked.targetRef)).toBeNull();
      await DaemonClient.forRepo(repo).call("integration.approve", { integrationId: checked.id, candidateCommit: checked.candidate!.commit, validationId: checked.validation!.id, approver: "reviewer" });
    }
    const delivered = await waitFor(() => service.integrations.get(requested.id), record => record.status === "DELIVERED");
    expect(await resolveRef(repo, delivered.targetRef)).toBe(sourceCommit);
    expect(await resolveRef(repo, delivered.delivery!.receiptRef)).toBe(sourceCommit);
    expect(service.getTask("A").status).toBe("DONE"); expect(await getHeadCommit(repo)).toBe(root);
    expect(service.listSnapshots(100).filter(snapshot => snapshot.kind === "repository" && snapshot.manifest.metadata?.["integrationId"] === delivered.id)).toHaveLength(1);
    expect(service.listSnapshots(100).every(snapshot => snapshot.refCount === 0)).toBe(true);
    await restored.stop();
    const again = new SupervisorDaemon({ repoRoot: repo }); scope.defer(() => again.stop()); await again.start();
    expect(service.integrations.get(requested.id).delivery!.snapshotId).toBe(delivered.delivery!.snapshotId);
    expect(service.listSnapshots(100).filter(snapshot => snapshot.kind === "repository" && snapshot.manifest.metadata?.["integrationId"] === delivered.id)).toHaveLength(1);
  });
});
