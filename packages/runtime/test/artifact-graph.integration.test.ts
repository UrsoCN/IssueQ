import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import { runGit } from "@issueq/git";
import type { ActionInputManifest, AgentRunRecord, PreparedManifestInput } from "@issueq/protocol";
import type { AgentRequest } from "@issueq/runtime";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
type Reprepare = { invalidKeys: string[]; expectedHeads: Record<string, string>; retainedArtifacts: Array<{ id: string; logicalKey: string; contentPath: string; contentHash: string }> };
async function fixture() {
  const repo = await createTestGitRepo(scope, "issueq-graph-worker-", { "left.txt": "L1", "right.txt": "R1", "deferred.txt": "D1" });
  const { service } = scope.initWorkspace(repo);
  fs.writeFileSync(service.paths.configPath, JSON.stringify({ ...service.loadConfig(), retention: { worktreeMs: 0, refMs: 0 } }));
  service.createTask({ id: "T", title: "T" });
  const hooks: { onStart?: (request: AgentRequest) => void } = {};
  const controlled = new ControlledAdapter({ onStart: request => hooks.onStart?.(request), prepManifestForTask: request => {
    const contextPath = request.env?.["ISSUEQ_REPREPARE_INPUT_PATH"];
    const context: Reprepare | null = contextPath ? JSON.parse(fs.readFileSync(contextPath, "utf8")) as Reprepare : null;
    const keys = context?.invalidKeys ?? ["left", "right", "aggregate"];
    const artifacts = keys.map(logicalKey => {
      const contentPath = path.join(request.workspace, `${logicalKey}.md`);
      const content = logicalKey === "aggregate" ? "aggregate" : fs.readFileSync(path.join(request.workspace, `${logicalKey}.txt`), "utf8");
      fs.writeFileSync(contentPath, content);
      return { logicalKey, kind: "plan" as const, contentPath, read_set: logicalKey === "aggregate" ? [] : [{ resourceUri: `${logicalKey}.txt`, readPolicy: "selective" as const }], dependsOn: logicalKey === "aggregate" ? ["left"] : [] };
    });
    return { artifacts, read_set: [{ resourceUri: "deferred.txt", readPolicy: "deferred" }], ...(context ? { mode: "patch", expectedHeads: context.expectedHeads } : {}) } satisfies PreparedManifestInput;
  } });
  const registry = new AdapterRegistry(); registry.register(controlled);
  const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters: registry, scheduler: { enabled: false } });
  scope.defer(() => supervisor.stop()); await supervisor.start();
  const client = DaemonClient.forRepo(repo);
  const prepare = async () => {
    await client.call("task.prepare", { taskId: "T" }); await controlled.complete("T", "prep");
    return waitFor(() => service.getTask("T"), task => task.status === "ACTION_READY" || task.status === "BLOCKED");
  };
  const change = async (file: string, contents: string) => {
    fs.writeFileSync(path.join(repo, file), contents); await runGit(repo, ["add", file]); await runGit(repo, ["commit", "-m", `change ${file}`]);
    return client.call("task.validate", { taskId: "T" });
  };
  return { repo, service, supervisor, client, controlled, registry, hooks, prepare, change };
}

describe("actual Artifact subgraph recomputation and Action consumption", () => {
  it("hands retained verified bytes to Prep, patches two rounds and consumes all current versions with fresh deferred bytes", async () => {
    const { service, client, controlled, prepare, change } = await fixture();
    expect((await prepare()).status).toBe("ACTION_READY");
    const original = service.artifactGraph.getHeads("T");
    for (const [file, contents, retained] of [["left.txt", "L2", "right"], ["right.txt", "R2", "left"]]) {
      await change(file!, contents!);
      await client.call("task.prepare", { taskId: "T" });
      const request = controlled.requests[0]!;
      expect(request.env?.["ISSUEQ_REPREPARE_INPUT_PATH"]).toBeTruthy();
      const context = JSON.parse(fs.readFileSync(request.env!["ISSUEQ_REPREPARE_INPUT_PATH"]!, "utf8")) as Reprepare;
      const kept = context.retainedArtifacts.find(artifact => artifact.logicalKey === retained)!;
      expect(kept).toBeTruthy(); expect(fs.readFileSync(kept.contentPath, "utf8")).toBe(retained === "right" ? "R1" : "L2");
      await controlled.complete("T", "prep");
      await waitFor(() => service.getTask("T"), task => task.status === "ACTION_READY");
    }
    expect(service.artifactGraph.getHeads("T").aggregate!.version).toBe(2);
    expect(service.artifactGraph.getHeads("T").right!.version).toBe(2);
    await change("deferred.txt", "D2");
    const run = await client.call<AgentRunRecord>("run.spawn", { taskId: "T" });
    const request = controlled.requests.find(item => item.runId === run.id)!;
    const input = JSON.parse(fs.readFileSync(request.env!["ISSUEQ_ACTION_INPUT_PATH"]!, "utf8")) as ActionInputManifest;
    expect(input.artifacts.map(artifact => [artifact.logicalKey, fs.readFileSync(artifact.contentPath, "utf8")])).toEqual([["aggregate", "aggregate"], ["left", "L2"], ["right", "R2"]]);
    expect(fs.readFileSync(input.deferredResources[0]!.contentPath!, "utf8")).toBe("D2");
    expect(service.artifactGraph.getVersion(original.right!.id).status).toBe("DISCARDED");
  });

  it("rejects mutated retained bytes before starting a partial Prep worker", async () => {
    const { service, client, controlled, prepare, change } = await fixture(); await prepare();
    await change("left.txt", "L2");
    fs.writeFileSync(service.artifactGraph.getHeads("T").right!.contentPath, "tampered");
    await expect(client.call("task.prepare", { taskId: "T" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(controlled.requests).toHaveLength(0);
    expect(service.listActiveRuns()).toHaveLength(0);
    expect(service.getMaintenanceInventory().snapshots.every(snapshot => service.getSnapshot(snapshot.id).refCount === 0)).toBe(true);
  });

  it("rejects a late patch after repository inputs move, preserving old versions and releasing its pin", async () => {
    const { repo, service, client, controlled, prepare, change } = await fixture(); await prepare(); await change("left.txt", "L2");
    const run = await client.call<AgentRunRecord>("task.prepare", { taskId: "T" });
    fs.writeFileSync(path.join(repo, "right.txt"), "R2"); await runGit(repo, ["add", "right.txt"]); await runGit(repo, ["commit", "-m", "move input during patch"]);
    await controlled.complete("T", "prep");
    await waitFor(() => service.getRun(run.id), worker => worker.status === "FAILED");
    expect(service.getTask("T").status).toBe("BLOCKED");
    expect(service.artifactGraph.getHeads("T").left!.version).toBe(1);
    expect(service.getSnapshot(run.baseSnapshotId!).refCount).toBe(0);
    expect(service.listPendingRunFinalizations()).toEqual([]);
  });

  it("checks copied retained bytes again at activation and compensates the startup failure", async () => {
    const { service, client, controlled, hooks, prepare, change } = await fixture(); await prepare(); await change("left.txt", "L2");
    hooks.onStart = request => {
      const context = JSON.parse(fs.readFileSync(request.env!["ISSUEQ_REPREPARE_INPUT_PATH"]!, "utf8")) as Reprepare;
      fs.writeFileSync(context.retainedArtifacts[0]!.contentPath, "changed during startup");
    };
    await expect(client.call("task.prepare", { taskId: "T" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(controlled.requests).toHaveLength(0); expect(service.listActiveRuns()).toHaveLength(0);
  });

  it("reopens partial context and protects retained source Snapshots through GC and restart", async () => {
    const { repo, service, supervisor, client, controlled, registry, prepare, change } = await fixture(); await prepare();
    const original = service.artifactGraph.getHeads("T"); await change("left.txt", "L2");
    const context = service.getTaskPreparation("T")!.reprepare;
    await client.call("gc", { apply: true });
    expect(service.getSnapshot(original.right!.snapshotId!).gitCommit).toBeTruthy();
    await supervisor.stop();
    const restarted = new SupervisorDaemon({ repoRoot: repo, adapters: registry, scheduler: { enabled: false } }); scope.defer(() => restarted.stop()); await restarted.start();
    expect(service.getTaskPreparation("T")!.reprepare).toEqual(context);
    await client.call("task.prepare", { taskId: "T" }); await controlled.complete("T", "prep");
    await waitFor(() => service.getTask("T"), task => task.status === "ACTION_READY");
    expect(service.artifactGraph.getHeads("T").right!.id).toBe(original.right!.id);
  });
});
