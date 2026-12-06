import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { openDatabase } from "@issueq/core";
import { createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
const moduleUrl = new URL("../dist/index.js", import.meta.url).href;
const sqliteUrl = pathToFileURL(createRequire(import.meta.url).resolve("better-sqlite3")).href;

describe("real concurrent migration startup", () => {
  it.each(["fresh", "0.3"])("migrates %s once when two openDatabase processes both observe old migrations", async version => {
    const control = scope.tempDir("issueq-migration-processes-");
    const filename = path.join(control, "state.db");
    const initial = new Database(filename);
    if (version === "0.3") initial.exec(fs.readFileSync(new URL("./fixtures/schema-0.3.sql", import.meta.url), "utf8"));
    initial.pragma("journal_mode = WAL");
    initial.close();
    const releasePath = path.join(control, "release");
    const script = path.join(control, "opener.mjs");
    fs.writeFileSync(script, `
      import fs from "node:fs";
      import Database from ${JSON.stringify(sqliteUrl)};
      import { openDatabase } from ${JSON.stringify(moduleUrl)};
      const prepare = Database.prototype.prepare;
      Database.prototype.prepare = function(sql) {
        const statement = prepare.call(this, sql);
        if (sql === "SELECT version FROM schema_migrations") {
          const all = statement.all;
          statement.all = function() {
            const observed = all.call(this);
            fs.writeFileSync(${JSON.stringify(control)} + "/ready-" + process.argv[2], "ready");
            const deadline = Date.now() + 5000;
            while (!fs.existsSync(${JSON.stringify(releasePath)})) {
              if (Date.now() > deadline) throw new Error("migration barrier timed out");
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }
            return observed;
          };
        }
        return statement;
      };
      const db = openDatabase(${JSON.stringify(filename)});
      if (db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n < 16) throw new Error("missing migrations");
      if (db.pragma("foreign_key_check").length) throw new Error("foreign key violation");
      db.close();
    `);
    const children = ["1", "2"].map(id => {
      const child = spawn(process.execPath, [script, id], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
      const closed = new Promise<number | null>(resolve => child.once("close", resolve));
      scope.defer(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; });
      return { closed, stderr: () => stderr };
    });
    try { await waitFor(() => ["1", "2"].every(id => fs.existsSync(path.join(control, "ready-" + id))), Boolean); }
    finally { fs.writeFileSync(releasePath, "release"); }
    for (const child of children) expect(await child.closed, child.stderr()).toBe(0);
    const reopened = openDatabase(filename);
    scope.defer(() => { reopened.close(); });
    expect(reopened.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()).toEqual({ count: 17 });
  });
});
