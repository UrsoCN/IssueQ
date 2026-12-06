import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { IssueQService } from "@issueq/core";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
describe("released state upgrade", () => {
  it("upgrades a populated 0.3 database and preserves rows and event cursors across repeated reopen", () => {
    const repo = scope.tempDir("issueq-upgrade-"); const state = path.join(repo, ".issueq"); fs.mkdirSync(state);
    const db = new Database(path.join(state, "issueq.db"));
    try {
      db.exec(fs.readFileSync(new URL("./fixtures/schema-0.3.sql", import.meta.url), "utf8"));
      db.exec(`INSERT INTO tasks(id,title,status,created_at,updated_at) VALUES ('A','legacy','PREPARED','old','old');
        INSERT INTO snapshots(id,git_commit,manifest_json,created_at) VALUES ('S','old-commit','{"files":{"src/a.ts":"hash"},"contractHashes":{}}','old');
        INSERT INTO artifacts(id,task_id,kind,snapshot_id,content_path,status,created_at) VALUES ('ART','A','plan','S','plan.md','VALID','old');
        INSERT INTO read_sets(id,task_id,artifact_id,snapshot_id,resource_uri,resource_hash,importance,read_policy,created_at)
          VALUES ('RS','A','ART','S','./src/a.ts','MISSING','critical','eager','old');
        INSERT INTO task_preparations(task_id,base_snapshot_id,manifest_json,watched_boundaries_json,deferred_resources_json,assumptions_json,updated_at)
          VALUES ('A','S','{"artifacts":[],"read_set":[]}','[]','[]','[]','old');
        INSERT INTO agent_runs(id,task_id,role,adapter,status,created_at,updated_at) VALUES ('old-run','A','qa','mock','FAILED','old','old');
        INSERT INTO events(type,entity_type,entity_id,payload_json,idempotency_key,created_at) VALUES ('TASK_CREATED','task','A','{}','original','old');
        INSERT INTO event_cursors(cursor_name,last_seq,updated_at) VALUES ('consumer',1,'old');`);
    } finally { db.close(); }
    for (let attempt = 0; attempt < 2; attempt++) {
      const service = IssueQService.open(repo);
      try {
        expect(service.getTask("A")).toMatchObject({ title: "legacy", status: "PREPARED", currentQaRunId: null,
          automation: { paused: false, repairAttempts: 0, qaInfraRetries: 0, nextAttemptAt: null, blockedReason: null } });
        expect(service.listArtifacts({ taskId: "A" })[0]).toMatchObject({ id: "ART", contentHash: null });
        expect(service.listReadSets("A")[0]).toMatchObject({ resourceUri: "src/a.ts", resourceHash: "hash" });
        expect(service.getTaskPreparation("A")?.validatedSnapshotId).toBeNull();
        expect(service.db.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()).toEqual({ count: 17 });
        expect(service.getTaskPreparation("A")?.specificationKey).toBeNull();
        expect(service.integrations.list()).toEqual([]);
        expect(service.listUnreconciledTerminalRuns().map(run => run.id)).toEqual(["old-run"]);
        expect(service.readEvents({ cursor: "consumer", advanceCursor: false, limit: 20 }).events).toHaveLength(0);
        expect(service.db.pragma("foreign_key_check")).toEqual([]);
      } finally { service.close(); }
    }
  });
});
