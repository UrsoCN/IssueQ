import { describe, expect, it } from "vitest";
import { IssueQService, snapshotResourceHash } from "@issueq/core";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
const files = { "src/left.ts": "L", "src/right.ts": "R", "other.ts": "O" };
function artifact(logicalKey: string, resource?: string, dependsOn: string[] = [], suffix = "1") {
  return { logicalKey, kind: "plan" as const, contentPath: `/tmp/${logicalKey}-${suffix}.md`, contentHash: suffix === "1" ? "a".repeat(64) : "b".repeat(64),
    read_set: resource ? [{ resourceUri: resource, readPolicy: "selective" as const }] : [], dependsOn };
}
function fixture() {
  const repo = scope.tempDir("issueq-artifact-dag-"); const { service } = scope.initWorkspace(repo);
  service.createTask({ id: "T", title: "T" }); service.transitionTask("T", "PREPARING");
  const base = service.createSnapshot({ gitCommit: "base", files });
  return { repo, service, base };
}
function prepare(service: IssueQService, baseId: string) {
  service.recordPreparedManifest("T", baseId, { artifacts: [artifact("left", "src/left.ts"), artifact("right", "src/right.ts"), artifact("aggregate", undefined, ["left"])], read_set: [] });
  service.transitionTask("T", "PREPARED"); service.validateTaskPreparation("T", baseId);
}

describe("immutable Artifact DAG and selective reprepare", () => {
  it("persists stable heads, immutable versions and explicit per-artifact read ownership across reopen", () => {
    const { repo, service, base } = fixture(); prepare(service, base.id);
    const heads = service.artifactGraph.getHeads("T");
    expect(Object.keys(heads).sort()).toEqual(["aggregate", "left", "right"]);
    expect(heads.left).toMatchObject({ logicalKey: "left", version: 1, status: "VALID", validatedSnapshotId: base.id });
    expect(service.listReadSets("T").map(read => read.artifactId).sort()).toEqual([heads.left!.id, heads.right!.id].sort());
    expect(service.artifactGraph.getDependencies(heads.aggregate!.id)).toEqual([heads.left!.id]);
    service.close(); const reopened = IssueQService.open(repo); scope.defer(() => reopened.close());
    expect(reopened.artifactGraph.getHeads("T")).toEqual(heads);
  });

  it("invalidates only a changed resource's transitive subgraph and patches it without replacing an independent version", () => {
    const { service, base } = fixture(); prepare(service, base.id);
    const original = service.artifactGraph.getHeads("T");
    const target = service.createSnapshot({ gitCommit: "new", files: { ...files, "src/left.ts": "L2" } });
    const decision = service.validateTaskPreparation("T", target.id);
    expect(decision).toMatchObject({ valid: false, invalidatedArtifactKeys: ["aggregate", "left"], reusedArtifactKeys: ["right"] });
    const context = service.getTaskPreparation("T")!.reprepare!;
    expect(context).toMatchObject({ targetSnapshotId: target.id, invalidKeys: ["aggregate", "left"] });
    service.recordPreparedManifest("T", target.id, { mode: "patch", expectedHeads: context.expectedHeads,
      artifacts: [artifact("left", "src/left.ts", [], "2"), artifact("aggregate", undefined, ["left"], "2")], read_set: [] });
    service.transitionTask("T", "PREPARED"); expect(service.validateTaskPreparation("T", target.id).valid).toBe(true);
    const current = service.artifactGraph.getHeads("T");
    expect(current.right!.id).toBe(original.right!.id); expect(current.right!.version).toBe(1);
    expect(current.left!.version).toBe(2); expect(current.aggregate!.version).toBe(2);
    expect(service.artifactGraph.getVersion(original.left!.id)).toMatchObject({ contentPath: "/tmp/left-1.md", contentHash: "a".repeat(64), status: "DISCARDED" });
    expect(service.snapshots.listPreparationArtifacts("T")).toHaveLength(3);
    expect(service.listReadSets("T").map(read => read.artifactId).sort()).toEqual([current.left!.id, original.right!.id].sort());
  });

  it("rejects cycles, duplicate keys, missing dependencies and stale patch bindings atomically", () => {
    const { service, base } = fixture();
    for (const artifacts of [[artifact("a", undefined, ["b"]), artifact("b", undefined, ["a"])], [artifact("a"), artifact("a")], [artifact("a", undefined, ["missing"])]]) {
      expect(() => service.recordPreparedManifest("T", base.id, { artifacts, read_set: [] })).toThrow();
      expect(service.listArtifacts({ taskId: "T" })).toEqual([]);
      expect(service.getTaskPreparation("T")).toBeNull();
    }
    prepare(service, base.id); const previous = service.artifactGraph.getHeads("T");
    const target = service.createSnapshot({ gitCommit: "next", files: { ...files, "src/left.ts": "L2" } });
    service.validateTaskPreparation("T", target.id);
    expect(() => service.recordPreparedManifest("T", target.id, { mode: "patch", expectedHeads: { left: "old" }, artifacts: [artifact("left", "src/left.ts", [], "2")], read_set: [] })).toThrow("heads");
    expect(service.artifactGraph.getHeads("T").left!.id).toBe(previous.left!.id);
    expect(service.listArtifacts({ taskId: "T" })).toHaveLength(3);
  });

  it("uses directory additions and contract boundaries, and conservatively invalidates incomplete declarations", () => {
    const { service, base } = fixture();
    service.recordPreparedManifest("T", base.id, { artifacts: [
      { ...artifact("directory"), read_set: [{ resourceUri: "src", resourceKind: "directory", readPolicy: "selective" }] },
      artifact("module", "src/right.ts"),
      { logicalKey: "unknown", kind: "plan", contentPath: "/tmp/unknown.md", contentHash: "a".repeat(64) },
    ], read_set: [] });
    service.transitionTask("T", "PREPARED"); service.validateTaskPreparation("T", base.id);
    const target = service.createSnapshot({ gitCommit: "boundary", files: { ...files, "src/types.ts": "changed" } });
    expect(service.validateTaskPreparation("T", target.id).invalidatedArtifactKeys).toEqual(["directory", "module", "unknown"]);
  });

  it("invalidates current consumers when an external immutable input head is replaced", () => {
    const { service, base } = fixture(); prepare(service, base.id);
    const left = service.artifactGraph.getHeads("T").left!;
    service.createTask({ id: "D", title: "D" }); service.transitionTask("D", "PREPARING");
    service.recordPreparedManifest("D", base.id, { artifacts: [artifact("consumer", undefined, [left.id])], read_set: [] });
    service.transitionTask("D", "PREPARED"); service.validateTaskPreparation("D", base.id);
    service.transitionTask("T", "BLOCKED"); service.transitionTask("T", "READY"); service.transitionTask("T", "PREPARING");
    service.recordPreparedManifest("T", base.id, { artifacts: [artifact("left", "src/left.ts", [], "2")], read_set: [] });
    expect(service.getTask("D").status).toBe("REPREPARING");
    expect(service.artifactGraph.getHeads("D").consumer!.status).toBe("INVALID");
    expect(service.artifactGraph.getDependencies(service.artifactGraph.getHeads("D").consumer!.id)).toEqual([left.id]);
  });

  it("propagates validation failure to external consumers and rejects logical cycles across replacement versions", () => {
    const { service, base } = fixture(); prepare(service, base.id);
    const left = service.artifactGraph.getHeads("T").left!;
    service.createTask({ id: "D", title: "D" }); service.transitionTask("D", "PREPARING");
    service.recordPreparedManifest("D", base.id, { artifacts: [artifact("consumer", undefined, [left.id])], read_set: [] });
    service.transitionTask("D", "PREPARED"); service.validateTaskPreparation("D", base.id);
    const consumer = service.artifactGraph.getHeads("D").consumer!;
    expect(() => service.recordPreparedManifest("T", base.id, { artifacts: [artifact("left", undefined, [consumer.id])], read_set: [] })).toThrow("cycle");
    expect(service.artifactGraph.getHeads("T").left!.id).toBe(left.id);
    const target = service.createSnapshot({ gitCommit: "invalid", files: { ...files, "src/left.ts": "L2" } });
    service.validateTaskPreparation("T", target.id);
    expect(service.getTask("D").status).toBe("REPREPARING");
    expect(service.artifactGraph.getHeads("D").consumer!.status).toBe("INVALID");
  });

  it("rejects a durable late patch atomically, retires the failed Run and releases its pin", () => {
    const { service, base } = fixture(); prepare(service, base.id);
    const target = service.createSnapshot({ gitCommit: "target", files: { ...files, "src/left.ts": "L2" } });
    service.validateTaskPreparation("T", target.id);
    const context = service.getTaskPreparation("T")!.reprepare!;
    const run = service.createRunRecord({ taskId: "T", role: "prep", adapter: "mock", baseSnapshotId: target.id });
    service.pinSnapshot(target.id, run.id); service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING");
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "late patch", preparation: { baseSnapshotId: target.id,
      manifest: { snapshotId: target.id, mode: "patch", expectedHeads: { ...context.expectedHeads, left: "stale" },
        artifacts: [artifact("left", "src/left.ts", [], "2"), artifact("aggregate", undefined, ["left"], "2")], read_set: [] } } });
    expect(service.applyRunFinalization(run.id).status).toBe("FAILED");
    expect(service.getTask("T").status).toBe("BLOCKED");
    expect(service.getSnapshot(target.id).refCount).toBe(0);
    expect(service.listPendingRunFinalizations()).toEqual([]);
    expect(service.artifactGraph.getHeads("T").left!.version).toBe(1);
    expect(service.applyRunFinalization(run.id).status).toBe("FAILED");
  });

  it("hashes explicit contracts and preserves legacy full reports without leaking historical graph Read Sets", () => {
    const { service, base } = fixture();
    const contract = service.createSnapshot({ gitCommit: "contract", files, contractHashes: { "contracts/api": "C1" } });
    expect(snapshotResourceHash(contract, "contracts/api", "contract")).toBe("C1");
    service.recordPreparedManifest("T", contract.id, { artifacts: [{ ...artifact("api"), read_set: [{ resourceUri: "contracts/api", resourceKind: "contract" }] }], read_set: [] });
    service.transitionTask("T", "PREPARED"); service.validateTaskPreparation("T", contract.id);
    const changed = service.createSnapshot({ gitCommit: "new-contract", files, contractHashes: { "contracts/api": "C2" } });
    expect(service.validateTaskPreparation("T", changed.id).invalidatedArtifactKeys).toEqual(["api"]);
    service.recordPreparedManifest("T", base.id, { artifacts: [{ kind: "plan", contentPath: "/tmp/legacy.md" }], read_set: [{ resourceUri: "other.ts" }] });
    expect(service.artifactGraph.getHeads("T")).toEqual({});
    expect(service.listReadSets("T").map(read => read.resourceUri)).toEqual(["other.ts"]);
    service.transitionTask("T", "PREPARED"); expect(service.validateTaskPreparation("T", base.id).valid).toBe(true);
  });

  it("binds Action to exact Artifact versions and invalidates active results after a head replacement", () => {
    const { service, base } = fixture(); prepare(service, base.id);
    const run = service.createRunRecord({ taskId: "T", role: "coding", adapter: "mock" });
    const bound = service.bindRunInput(run.id, base.gitCommit, base.id);
    expect(bound.inputVersions!.artifactVersions).toHaveLength(3);
    service.transitionRun(run.id, "STARTING"); service.transitionRun(run.id, "RUNNING"); service.transitionTask("T", "EXECUTING");
    service.recordPreparedManifest("T", base.id, { artifacts: [artifact("left", "src/left.ts", [], "2")], read_set: [] });
    expect(service.isRunInputCurrent(run.id)).toBe(false);
    expect(service.getTask("T")).toMatchObject({ status: "BLOCKED", result: { valid: false } });
    service.stageRunFinalization({ runId: run.id, status: "COMPLETED", summary: "old Action", outputCommit: "late" });
    service.applyRunFinalization(run.id);
    expect(service.getTask("T").headCommit).toBeNull();
    expect(service.listCompletionBuffer({ taskId: "T" })[0]).toMatchObject({ qaStatus: "STALE", resultValid: false });
  });
});
