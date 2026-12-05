import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { IssueQService, IssueQueue, ResourceScoreboard } from "../packages/core/dist/index.js";
import { SchedulerLoop } from "../packages/runtime/dist/index.js";

for (const size of [1000, 10000]) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-benchmark-"));
  const { service } = IssueQService.initWorkspace(repo);
  try {
    const now = new Date().toISOString();
    service.db.transaction(() => {
      const task = service.db.prepare("INSERT INTO tasks(id,title,status,created_at,updated_at) VALUES (?,?,'READY',?,?)");
      const edge = service.db.prepare("INSERT INTO task_dependencies(task_id,depends_on_task_id,dep_stage,created_at) VALUES (?,?,'action',?)");
      for (let i = 0; i < size; i++) { task.run(`T${i}`, `Task ${i}`, now, now); if (i) edge.run(`T${i}`, `T${i - 1}`, now); }
    })();
    let sql = 0;
    const prepare = service.db.prepare.bind(service.db);
    service.db.prepare = (query) => {
      const statement = prepare(query);
      return new Proxy(statement, { get(target, key) {
        const value = target[key];
        if (typeof value !== "function") return value;
        return (...args) => { if (["get", "all", "run", "iterate"].includes(key)) sql++; return value.apply(target, args); };
      } });
    };
    const measure = async (work) => {
      sql = 0;
      const start = performance.now();
      const timer = new Promise(resolve => setTimeout(() => resolve(performance.now() - start), 0));
      await work();
      const durationMs = performance.now() - start;
      return { durationMs: +durationMs.toFixed(2), sqlStatements: sql, eventLoopDelayMs: +(await timer).toFixed(2) };
    };
    const cold = await measure(() => IssueQueue.build(service));
    const warm = await measure(() => IssueQueue.build(service));
    const config = service.loadConfig();
    config.concurrency.coding = 0;
    fs.writeFileSync(service.paths.configPath, JSON.stringify(config));
    const loop = new SchedulerLoop({ service, scoreboard: new ResourceScoreboard(config), enabled: false, tickIntervalMs: 500,
      dispatch: async () => { throw new Error("Benchmark must not start Workers"); } });
    const tick = await measure(() => loop.tick({ force: true }));
    loop.stop();
    console.log(JSON.stringify({ size, graph: "chain", cold, warm, tick }));
  } finally { service.close(); fs.rmSync(repo, { recursive: true, force: true }); }
}
