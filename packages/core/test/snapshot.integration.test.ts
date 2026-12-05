import { createTestScope } from "../../../test/helpers.js";
import { describe, expect, it } from "vitest";
import { IssueQError } from "@issueq/protocol";
import { IssueQService } from "@issueq/core";

const scope = createTestScope();

function makeTempDir(): string {
  return scope.tempDir("issueq-snapshot-test-");
}

describe("@issueq/core SnapshotManager, Artifacts & ReadSets", () => {
  it("persists run ownership, idempotently releases pins, and protects live owners from anonymous releases", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);
    const old = service.createSnapshot({ gitCommit: "1".repeat(40) });
    const runs = ["A", "B"].map((id) => {
      service.createTask({ id, title: id });
      return service.createRunRecord({ taskId: id, role: "prep", adapter: "mock", baseSnapshotId: old.id });
    });
    for (const run of runs) service.pinSnapshot(old.id, run.id);
    expect(service.pinSnapshot(old.id, runs[0]!.id).refCount).toBe(2);
    service.createSnapshot({ gitCommit: "2".repeat(40) });
    expect(service.releaseSnapshot(old.id).refCount).toBe(2);
    service.close();
    const reopened = IssueQService.open(dir);
    scope.defer(() => reopened.close());
    expect(reopened.releaseRunSnapshot(runs[0]!.id)).toBe(true);
    expect(reopened.releaseRunSnapshot(runs[0]!.id)).toBe(false);
    expect(reopened.getSnapshot(old.id)).toMatchObject({ refCount: 1, gcEligible: false });
    expect(reopened.releaseRunSnapshot(runs[1]!.id)).toBe(true);
    expect(reopened.getSnapshot(old.id)).toMatchObject({ refCount: 0, gcEligible: true });
    expect(() => reopened.pinSnapshot(old.id, runs[0]!.id)).toThrowError(IssueQError);
  });
  it("keeps a retired snapshot alive until all readers release it and never makes its ref_count negative", () => {
    const { service } = scope.initWorkspace(makeTempDir());
    const old = service.createSnapshot({ gitCommit: "1".repeat(40), files: { "src/a.ts": "old" } });
    service.acquireSnapshot(old.id);
    service.acquireSnapshot(old.id);
    const latest = service.createSnapshot({ gitCommit: "2".repeat(40), files: { "src/a.ts": "new" } });

    expect(service.releaseSnapshot(old.id)).toMatchObject({ refCount: 1, gcEligible: false });
    expect(service.releaseSnapshot(old.id)).toMatchObject({ refCount: 0, gcEligible: true });
    expect(service.releaseSnapshot(old.id)).toMatchObject({ refCount: 0, gcEligible: true });
    expect(service.getSnapshot(old.id).manifest.files["src/a.ts"]).toBe("old");
    expect(service.releaseSnapshot(latest.id)).toMatchObject({ refCount: 0, gcEligible: false });
  });

  it("supports RCU snapshot semantics: publishing new snapshots never blocks active readers and tracks ref_count/gc_eligible", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    try {
      const s1 = service.createSnapshot({
        gitCommit: "1111111111111111111111111111111111111111",
        files: { "src/a.ts": "hash-a1", "src/b.ts": "hash-b1" },
      });
      expect(s1.refCount).toBe(0);
      expect(s1.gcEligible).toBe(false);
      expect(service.getLatestSnapshot()?.id).toBe(s1.id);

      // Reader acquires S1
      const s1Acquired = service.acquireSnapshot(s1.id);
      expect(s1Acquired.refCount).toBe(1);
      expect(s1Acquired.gcEligible).toBe(false);

      // Writer publishes S2 concurrently while reader still holds S1
      const s2 = service.createSnapshot({
        gitCommit: "2222222222222222222222222222222222222222",
        files: { "src/a.ts": "hash-a2", "src/b.ts": "hash-b1" },
      });
      expect(service.getLatestSnapshot()?.id).toBe(s2.id);

      // S1 remains immutable and NOT gc_eligible because ref_count == 1
      const s1WhileHeld = service.getSnapshot(s1.id);
      expect(s1WhileHeld.refCount).toBe(1);
      expect(s1WhileHeld.gcEligible).toBe(false);
      expect(s1WhileHeld.manifest.files["src/a.ts"]).toBe("hash-a1");

      // Reader finishes and releases S1 -> ref_count drops to 0 and S1 becomes gc_eligible
      const s1Released = service.releaseSnapshot(s1.id);
      expect(s1Released.refCount).toBe(0);
      expect(s1Released.gcEligible).toBe(true);

      // Latest snapshot S2 is NOT gc_eligible even with ref_count == 0
      expect(service.getSnapshot(s2.id).gcEligible).toBe(false);

      // Unknown snapshot throws NOT_FOUND
      expect(() => service.getSnapshot("SNAP-missing")).toThrowError(IssueQError);
    } finally {
      service.close();
    }
  });

  it("registers artifacts and records PreparedManifest with read_set hash resolution", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    try {
      const snap = service.createSnapshot({
        gitCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        files: {
          "src/api/types.ts": "sha-types-v1",
          "src/api/handler.ts": "sha-handler-v1",
        },
      });
      const task = service.createTask({ id: "T-PREP", title: "Prepare task" });

      const manualArt = service.registerArtifact({
        taskId: task.id,
        kind: "analysis",
        snapshotId: snap.id,
        contentPath: ".issueq/artifacts/analysis.md",
      });
      expect(manualArt.status).toBe("VALID");
      expect(service.listArtifacts({ taskId: task.id })).toHaveLength(1);

      const recorded = service.recordPreparedManifest(task.id, snap.id, {
        artifacts: [
          { kind: "plan", contentPath: ".issueq/artifacts/plan.md" },
          { kind: "draft", contentPath: ".issueq/artifacts/draft.patch" },
        ],
        read_set: [
          {
            resourceUri: "src/api/types.ts",
            importance: "critical",
            readPolicy: "eager",
          },
          {
            resourceUri: "src/api/handler.ts",
            importance: "medium",
            readPolicy: "deferred",
          },
        ],
        watched_boundaries: ["src/api/"],
        deferred_resources: ["src/api/handler.ts"],
        assumptions: ["API response keeps envelope shape"],
      });

      expect(recorded.artifacts).toHaveLength(2);
      expect(recorded.readSets).toHaveLength(2);
      expect(recorded.readSets[0]!.resourceHash).toBe("sha-types-v1");
      expect(recorded.readSets[1]!.readPolicy).toBe("deferred");

      const prep = service.getTaskPreparation(task.id);
      expect(prep).not.toBeNull();
      expect(prep!.baseSnapshotId).toBe(snap.id);
      expect(prep!.watchedBoundaries).toEqual(["src/api/"]);
      expect(prep!.deferredResources).toEqual(["src/api/handler.ts"]);
      expect(prep!.assumptions).toEqual(["API response keeps envelope shape"]);

      // Previous manual artifact should be marked DISCARDED upon fresh manifest recording
      const allArts = service.listArtifacts({ taskId: task.id });
      const discarded = allArts.filter((a) => a.status === "DISCARDED");
      expect(discarded).toHaveLength(1);
    } finally {
      service.close();
    }
  });
});
