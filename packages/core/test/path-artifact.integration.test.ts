import { describe, expect, it } from "vitest";
import { PreparedManifestSchema } from "@issueq/protocol";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
const setup = () => scope.initWorkspace(scope.tempDir("issueq-path-artifact-" )).service;

describe("canonical paths and required artifacts", () => {
  it("normalizes storage and legacy aliases, and watches the repository root", () => {
    const service = setup();
    service.createTask({ id: "T", title: "T" });
    service.transitionTask("T", "PREPARING");
    service.transitionTask("T", "PREPARED");
    const snap = service.createSnapshot({ gitCommit: "a", files: { "./src/a.ts": "one" } });
    service.recordPreparedManifest("T", snap.id, { read_set: [{ resourceUri: "src/./a.ts" }], watched_boundaries: ["./"] });
    expect(service.listReadSets("T")[0]).toMatchObject({ resourceUri: "src/a.ts", resourceHash: "one" });
    service.db.prepare("UPDATE read_sets SET resource_uri = './src/a.ts', resource_hash = 'MISSING'").run();
    expect(service.validateTaskPreparation("T", snap.id).valid).toBe(true);
    const next = service.createSnapshot({ gitCommit: "b", files: { "src/a.ts": "one", "new.txt": "two" } });
    const decision = service.validateTaskPreparation("T", next.id);
    expect(decision.valid).toBe(false);
    expect(decision.boundaryViolations).toContain("new.txt");
  });

  it("rejects escaping, absolute and NUL paths throughout the manifest", () => {
    for (const resource of ["../secret", "a/../../secret", "/tmp/a", "C:\\data\\x", "a\u0000b"]) {
      for (const manifest of [{ read_set: [{ resourceUri: resource }] }, { watched_boundaries: [resource] }, { deferred_resources: [resource] }]) {
        expect(PreparedManifestSchema.safeParse(manifest).success).toBe(false);
      }
    }
    expect(PreparedManifestSchema.parse({ deferred_resources: ["src\\a/../b.ts"] }).deferred_resources).toEqual(["src/b.ts"]);
  });

  it("blocks absent, invalid and stale-version artifacts in batch and direct dependency checks", () => {
    const service = setup();
    service.createTask({ id: "A", title: "A" });
    service.transitionTask("A", "PREPARING");
    service.transitionTask("A", "PREPARED");
    service.createTask({ id: "B", title: "B" });
    service.addTaskDependency({ taskId: "B", dependsOnTaskId: "A", depStage: "prep", requiredArtifactType: "plan" });
    const check = () => {
      const direct = service.checkTaskDependencies("B", "prep");
      expect(service.getDependencyChecker().prepareBatch().checkTask("B", "prep")).toEqual(direct);
      return direct;
    };
    expect(check()).toMatchObject({ satisfied: false, blockingReasons: [{ taskId: "A", reason: "required_artifact_unavailable", requiredArtifactType: "plan" }] });
    const old = service.createSnapshot({ gitCommit: "old" });
    service.recordPreparedManifest("A", old.id, { artifacts: [{ kind: "plan", contentPath: "plan.md" }] });
    expect(check().satisfied).toBe(false);
    service.validateTaskPreparation("A", old.id);
    expect(check().satisfied).toBe(true);
    service.snapshots.updateTaskArtifactsStatus("A", "INVALID");
    expect(check().satisfied).toBe(false);
    const fresh = service.createSnapshot({ gitCommit: "new" });
    service.recordPreparedManifest("A", fresh.id, {});
    service.registerArtifact({ taskId: "A", kind: "plan", snapshotId: old.id, contentPath: "stale.md" });
    expect(check().satisfied).toBe(false);
  });
});
