import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { captureGitFileHashes, getHeadCommit, WorktreeManager } from "@issueq/git";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import type { AgentRequest } from "@issueq/runtime";
import type { AgentRunRecord } from "@issueq/protocol";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();

async function fixture(report?: (request: AgentRequest) => void, git = true) {
  const repo = git ? await createTestGitRepo(scope, "issueq-prep-error-") : scope.tempDir("issueq-prep-nongit-");
  const { service } = scope.initWorkspace(repo);
  service.createTask({ id: "A", title: "A" });
  const controlled = new ControlledAdapter({ onComplete: report, writePrepManifest: false });
  const adapters = new AdapterRegistry();
  adapters.register(controlled);
  const supervisor = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
  scope.defer(() => supervisor.stop());
  await supervisor.start();
  const client = DaemonClient.forRepo(repo);
  const prepare = (input = {}) => client.call<AgentRunRecord>("task.prepare", { taskId: "A", ...input });
  return { repo, service, controlled, client, prepare };
}

describe("Preparation input and report failures", () => {
  it.each(["missing", "malformed", "schema", "snapshot", "hash", "artifact"])("fails explicitly on %s output", async (mode) => {
    const { service, controlled, prepare } = await fixture((req) => {
      if (mode === "missing") return;
      const report = { snapshotId: mode === "snapshot" ? "SNAP-wrong" : req.snapshotId,
        artifacts: mode === "artifact" ? [{ kind: "plan", contentPath: "does-not-exist.md" }] : [],
        read_set: mode === "hash" ? [{ resourceUri: "README.md", resourceHash: "wrong" }] : [] };
      fs.writeFileSync(req.env!["ISSUEQ_PREP_MANIFEST_PATH"]!, mode === "malformed" ? "{bad" :
        mode === "schema" ? JSON.stringify({ snapshotId: req.snapshotId, artifacts: "wrong" }) : JSON.stringify(report));
    });
    const run = await prepare();
    await controlled.complete("A", "prep");
    const done = await waitFor(() => service.getRun(run.id), (record) => record.status !== "RUNNING");
    expect(done.status).toBe("FAILED");
    expect(service.getTask("A").status).toBe("BLOCKED");
    expect(done.error?.code).toBe("INVALID_INPUT");
    expect(service.getTaskPreparation("A")).toBeNull();
    await waitFor(() => service.getSnapshot(run.baseSnapshotId!), (snapshot) => snapshot.refCount === 0);
  });

  it.each(["commit", "hashes", "worktree", "no-worktree", "non-git"])("refuses invalid %s input without fallback execution", async (mode) => {
    const { repo, service, controlled, prepare } = await fixture(undefined, mode !== "non-git");
    const head = mode === "non-git" ? "HEAD" : (await getHeadCommit(repo))!;
    const snapshot = service.createSnapshot({ gitCommit: mode === "commit" ? "not-a-commit" : head,
      files: mode === "hashes" ? { "README.md": "wrong" } : mode === "non-git" ? {} : await captureGitFileHashes(repo, head) });
    const spy = mode === "worktree" ? vi.spyOn(WorktreeManager.prototype, "create").mockRejectedValue(new Error("injected checkout failure")) : null;
    try { await expect(prepare({ snapshotId: snapshot.id, createWorktree: mode !== "no-worktree" })).rejects.toBeDefined(); }
    finally { spy?.mockRestore(); }
    expect(controlled.requests).toHaveLength(0);
    expect(service.listActiveRuns()).toHaveLength(0);
    expect(service.getTask("A").status).toBe("BLOCKED");
    expect(service.getSnapshot(snapshot.id).refCount).toBe(0);
    expect(fs.readdirSync(service.paths.worktreesDir)).toHaveLength(0);
  });

  it("accepts an explicitly valid empty report", async () => {
    const { service, controlled, prepare } = await fixture((req) => {
      fs.writeFileSync(req.env!["ISSUEQ_PREP_MANIFEST_PATH"]!, JSON.stringify({ snapshotId: req.snapshotId, artifacts: [], read_set: [] }));
    });
    const run = await prepare();
    await controlled.complete("A", "prep");
    await waitFor(() => service.getTask("A"), (task) => task.status === "ACTION_READY");
    expect(service.getRun(run.id).status).toBe("COMPLETED");
  });

  it("rejects tracked source changes even with a valid report", async () => {
    const { service, controlled, prepare } = await fixture((req) => {
      fs.writeFileSync(path.join(req.workspace, "README.md"), "unexpected modification\n");
      fs.writeFileSync(req.env!["ISSUEQ_PREP_MANIFEST_PATH"]!, JSON.stringify({ snapshotId: req.snapshotId, artifacts: [], read_set: [] }));
    });
    const run = await prepare();
    await controlled.complete("A", "prep");
    await waitFor(() => service.getTask("A"), (task) => task.status === "BLOCKED");
    expect(service.getRun(run.id).error?.code).toBe("INVALID_INPUT");
  });

  it("archives readable artifacts before removing the Prep worktree", async () => {
    const { service, controlled, prepare } = await fixture((req) => {
      fs.writeFileSync(path.join(req.workspace, "plan.md"), "readable plan\n");
      fs.writeFileSync(req.env!["ISSUEQ_PREP_MANIFEST_PATH"]!, JSON.stringify({ snapshotId: req.snapshotId,
        artifacts: [{ kind: "plan", contentPath: "plan.md" }], read_set: [] }));
    });
    const run = await prepare();
    await controlled.complete("A", "prep");
    await waitFor(() => service.getTask("A"), (task) => task.status === "ACTION_READY");
    await waitFor(() => fs.existsSync(run.worktreePath!), (exists) => !exists);
    const artifact = service.listArtifacts({ taskId: "A" })[0]!;
    expect(fs.readFileSync(artifact.contentPath, "utf8")).toBe("readable plan\n");
    expect(artifact.contentPath.startsWith(service.paths.artifactsDir)).toBe(true);
  });
});
