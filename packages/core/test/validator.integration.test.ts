import { createTestScope } from "../../../test/helpers.js";
import { describe, expect, it } from "vitest";

const scope = createTestScope();

function makeTempDir(): string {
  return scope.tempDir("issueq-validator-test-");
}

describe("@issueq/core SnapshotValidator & anti-silent-stale-read", () => {
  it.each(["file", "contractHash"])("checks root directory declarations against changed %s contracts", mode => {
    const { service } = scope.initWorkspace(makeTempDir());
    const files = { "types.ts": "old", "src/logic.ts": "same" };
    const base = service.createSnapshot({ gitCommit: "1".repeat(40), files, contractHashes: { "src/api": "old" } });
    service.createTask({ id: "ROOT", title: "root consumer" });
    service.transitionTask("ROOT", "PREPARING");
    service.recordPreparedManifest("ROOT", base.id, { artifacts: [],
      read_set: [{ resourceUri: ".", resourceKind: "directory", readPolicy: "eager" }] });
    service.transitionTask("ROOT", "PREPARED");
    const target = service.createSnapshot({ gitCommit: "2".repeat(40),
      files: mode === "file" ? { ...files, "types.ts": "new" } : files,
      contractHashes: { "src/api": mode === "contractHash" ? "new" : "old" } });
    const result = service.validateTaskPreparation("ROOT", target.id);
    expect(result.valid).toBe(false);
    expect(result.boundaryViolations).toContain(mode === "file" ? "types.ts" : "src/api");
  });

  it("passes validation and transitions to ACTION_READY when only unrelated or deferred resources change", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    try {
      const s1 = service.createSnapshot({
        gitCommit: "1111111111111111111111111111111111111111",
        files: {
          "src/auth/login.ts": "sha-login-1",
          "src/auth/config.ts": "sha-cfg-1",
          "src/ui/button.ts": "sha-btn-1",
        },
      });

      const task = service.createTask({ id: "T-VAL-OK", title: "Auth work" });
      service.transitionTask(task.id, "PREPARING");
      service.recordPreparedManifest(task.id, s1.id, {
        artifacts: [{ kind: "plan", contentPath: ".issueq/artifacts/plan.md" }],
        read_set: [
          {
            resourceUri: "src/auth/login.ts",
            importance: "critical",
            readPolicy: "eager",
          },
          {
            resourceUri: "src/auth/config.ts",
            importance: "medium",
            readPolicy: "deferred",
          },
        ],
        watched_boundaries: ["src/auth/login.ts"],
        deferred_resources: ["src/auth/config.ts"],
        assumptions: ["Auth login signature unchanged"],
      });
      service.transitionTask(task.id, "PREPARED");
      service.transitionTask(task.id, "WAITING_DEPENDENCY");

      // Upstream modifies unrelated UI file AND deferred config file
      const s2 = service.createSnapshot({
        gitCommit: "2222222222222222222222222222222222222222",
        files: {
          "src/auth/login.ts": "sha-login-1",
          "src/auth/config.ts": "sha-cfg-2",
          "src/ui/button.ts": "sha-btn-2",
        },
      });

      const result = service.validateTaskPreparation(task.id, s2.id);
      expect(result.valid).toBe(true);
      expect(result.nextStatus).toBe("ACTION_READY");
      expect(result.invalidatedReadSets).toEqual([]);
      expect(result.boundaryViolations).toEqual([]);
      expect(result.deferredRefreshed).toEqual(["src/auth/config.ts"]);
      expect(service.getTask(task.id).status).toBe("ACTION_READY");
      expect(
        service.listArtifacts({ taskId: task.id }).every((a) => a.status === "VALID"),
      ).toBe(true);
    } finally {
      service.close();
    }
  });

  it("invalidates and transitions to REPREPARING when an eager read_set resource changes", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    try {
      const s1 = service.createSnapshot({
        gitCommit: "1111111111111111111111111111111111111111",
        files: { "src/orders/service.ts": "sha-1" },
      });
      const task = service.createTask({ id: "T-EAGER", title: "Order task" });
      service.transitionTask(task.id, "PREPARING");
      service.recordPreparedManifest(task.id, s1.id, {
        artifacts: [{ kind: "plan", contentPath: ".issueq/artifacts/order-plan.md" }],
        read_set: [
          {
            resourceUri: "src/orders/service.ts",
            importance: "critical",
            readPolicy: "eager",
          },
        ],
      });
      service.transitionTask(task.id, "PREPARED");

      const s2 = service.createSnapshot({
        gitCommit: "2222222222222222222222222222222222222222",
        files: { "src/orders/service.ts": "sha-2" },
      });

      const result = service.validateTaskPreparation(task.id, s2.id);
      expect(result.valid).toBe(false);
      expect(result.nextStatus).toBe("REPREPARING");
      expect(result.invalidatedReadSets).toEqual(["src/orders/service.ts"]);
      expect(service.getTask(task.id).status).toBe("REPREPARING");
      expect(
        service.listArtifacts({ taskId: task.id }).every((a) => a.status === "INVALID"),
      ).toBe(true);
    } finally {
      service.close();
    }
  });

  it("defends against LLM silent stale reads via watched_boundaries and conservative module contract checks", () => {
    const dir = makeTempDir();
    const { service } = scope.initWorkspace(dir);

    try {
      const s1 = service.createSnapshot({
        gitCommit: "1111111111111111111111111111111111111111",
        files: {
          "src/billing/calc.ts": "sha-calc-1",
          "src/billing/types.ts": "sha-types-1",
          "src/shared/contracts/invoice.ts": "sha-inv-1",
        },
      });

      // Case A: LLM forgot to declare src/billing/types.ts in read_set, only declared src/billing/calc.ts
      const taskA = service.createTask({ id: "T-SILENT", title: "Billing calc" });
      service.transitionTask(taskA.id, "PREPARING");
      service.recordPreparedManifest(taskA.id, s1.id, {
        artifacts: [{ kind: "analysis", contentPath: ".issueq/artifacts/a.md" }],
        read_set: [
          {
            resourceUri: "src/billing/calc.ts",
            importance: "medium",
            readPolicy: "eager",
          },
        ],
        watched_boundaries: [],
      });
      service.transitionTask(taskA.id, "PREPARED");

      // Case B: Task declares watched_boundaries on src/shared/contracts
      const taskB = service.createTask({ id: "T-BOUND", title: "Invoice consumer" });
      service.transitionTask(taskB.id, "PREPARING");
      service.recordPreparedManifest(taskB.id, s1.id, {
        artifacts: [{ kind: "analysis", contentPath: ".issueq/artifacts/b.md" }],
        read_set: [],
        watched_boundaries: ["src/shared/contracts"],
      });
      service.transitionTask(taskB.id, "PREPARED");

      // Upstream changes src/billing/types.ts and src/shared/contracts/invoice.ts
      const s2 = service.createSnapshot({
        gitCommit: "2222222222222222222222222222222222222222",
        files: {
          "src/billing/calc.ts": "sha-calc-1",
          "src/billing/types.ts": "sha-types-2",
          "src/shared/contracts/invoice.ts": "sha-inv-2",
        },
      });

      const resA = service.validateTaskPreparation(taskA.id, s2.id);
      expect(resA.valid).toBe(false);
      expect(resA.nextStatus).toBe("REPREPARING");
      expect(resA.boundaryViolations).toContain("src/billing/types.ts");
      expect(
        resA.reasons.some((r) => r.includes("conservative_contract_changed")),
      ).toBe(true);

      const resB = service.validateTaskPreparation(taskB.id, s2.id);
      expect(resB.valid).toBe(false);
      expect(resB.nextStatus).toBe("REPREPARING");
      expect(resB.boundaryViolations).toContain("src/shared/contracts/invoice.ts");
      expect(
        resB.reasons.some((r) => r.includes("watched_boundary_changed")),
      ).toBe(true);
    } finally {
      service.close();
    }
  });
});
