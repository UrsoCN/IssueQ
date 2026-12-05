import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { IssueQService, isTerminalAgentRunStatus } from "../packages/core/dist/index.js";
import { SupervisorDaemon, DaemonClient } from "../packages/runtime/dist/index.js";
import { runGit } from "../packages/git/dist/index.js";
import { keys, modes, scenarios, workload } from "./workload.mjs";

const { values: args } = parseArgs({ options: { rounds: { type: "string", default: "3" }, scenarios: { type: "string", default: scenarios.join(",") }, modes: { type: "string", default: modes.join(",") },
  "prep-unit-ms": { type: "string", default: "60" }, "action-ms": { type: "string", default: "120" }, "corrupt-output": { type: "boolean", default: false } } });
const rounds = Number(args.rounds); const prepUnitMs = Number(args["prep-unit-ms"]); const actionMs = Number(args["action-ms"]);
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 20, "rounds must be 1..20");
assert([prepUnitMs, actionMs].every(value => Number.isInteger(value) && value >= 0 && value <= 10_000), "durations must be 0..10000 ms");
const selectedScenarios = args.scenarios.split(","); const selectedModes = args.modes.split(",");
assert(selectedScenarios.every(value => scenarios.includes(value)) && selectedModes.every(value => modes.includes(value)), "Unknown scenario/mode");

async function sample(scenario, mode, round) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-workflow-benchmark-"));
  let supervisor; let service;
  const spec = workload(scenario);
  try {
    await runGit(repo, ["init", "-b", "main"]); await runGit(repo, ["config", "user.email", "benchmark@issueq.local"]); await runGit(repo, ["config", "user.name", "IssueQ Benchmark"]);
    for (const [file, value] of Object.entries(spec.initial)) { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), value); }
    fs.writeFileSync(path.join(repo, ".gitignore"), ".issueq/\n*.plan.json\n");
    await runGit(repo, ["add", "."]); await runGit(repo, ["commit", "-m", "benchmark base"]);
    const base = (await runGit(repo, ["rev-parse", "HEAD"])).stdout;
    ({ service } = IssueQService.initWorkspace(repo));
    const config = service.loadConfig(); config.defaultAdapter = "controlled-process";
    config.concurrency = { ...config.concurrency, coding: 4, prep: 4 }; config.maxWorktrees = 20;
    config.scheduler = { ...config.scheduler, enabled: false, requireQaForDependencies: false, speculativeBudget: 4 };
    config.cliAdapters = [{ name: "controlled-process", command: process.execPath, args: [path.resolve(import.meta.dirname, "worker.mjs")], stdinMode: "none", outputFormat: "json",
      env: { ISSUEQ_BENCH_MODE: mode, ISSUEQ_BENCH_SCENARIO: scenario, ISSUEQ_BENCH_PREP_UNIT_MS: String(prepUnitMs), ISSUEQ_BENCH_ACTION_MS: String(actionMs), ISSUEQ_BENCH_CORRUPT: args["corrupt-output"] ? "1" : "0" } }];
    fs.writeFileSync(service.paths.configPath, JSON.stringify(config));
    for (const [id, dependencies] of Object.entries(spec.dependencies)) {
      service.createTask({ id, title: id });
      for (const parent of dependencies) service.addTaskDependency({ taskId: id, dependsOnTaskId: parent, depStage: "action" });
    }
    supervisor = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false, requireQaForDependencies: false } }); await supervisor.start();
    const client = DaemonClient.forRepo(repo); const start = performance.now();
    const waitRun = async (run) => {
      const deadline = Date.now() + 30_000;
      while (!isTerminalAgentRunStatus(service.getRun(run.id).status) && Date.now() < deadline) await delay(5);
      const terminal = service.getRun(run.id); assert.equal(terminal.status, "COMPLETED", `${terminal.role} ${terminal.taskId}: ${terminal.summary}\n${terminal.status !== "COMPLETED" && terminal.logPath ? fs.readFileSync(terminal.logPath, "utf8") : ""}`);
      while (supervisor.scoreboard.has(run.id) && Date.now() < deadline) await delay(5);
      assert(!supervisor.scoreboard.has(run.id), "Finalization cleanup did not finish");
    };
    const prepare = async (id) => {
      await waitRun(await client.call("task.prepare", { taskId: id, adapter: "controlled-process" }));
      assert.equal(service.getTaskPreparation(id)?.manifest.artifacts.length, 3, `Preparation lost artifacts for ${id}`);
      const deadline = Date.now() + 30_000;
      while (["PREPARED", "VALIDATING"].includes(service.getTask(id).status) && Date.now() < deadline) await delay(5);
    };
    // Explicit launch order isolates preparation policy from automatic dispatch heuristics.
    // Baseline does the same three preparation units, only after dependencies finish.
    await Promise.all([...(mode === "baseline" ? [] : ["B", "C", "D"].map(prepare)),
      (async () => waitRun(await client.call("run.spawn", { taskId: "A", adapter: "controlled-process" })))()]);
    const done = new Set(["A"]); const outputs = { A: spec.expected.A };
    while (done.size < 4) {
      const ready = Object.keys(spec.dependencies).filter(id => !done.has(id) && spec.dependencies[id].every(parent => done.has(parent)));
      assert(ready.length, "DAG did not advance");
      await Promise.all(ready.map(async id => {
        if (mode === "baseline") { await prepare(id); await client.call("task.validate", { taskId: id }); }
        else if (service.getTask(id).status === "REPREPARING") await prepare(id);
        else { const validation = await client.call("task.validate", { taskId: id }); if (!validation.valid) await prepare(id); }
        const run = await client.call("run.spawn", { taskId: id, adapter: "controlled-process" }); await waitRun(run);
        const task = service.getTask(id); const actual = JSON.parse((await runGit(repo, ["show", `${task.headCommit}:results/${id}.json`])).stdout);
        assert.deepEqual(actual, spec.expected[id], `Incorrect produced result ${id}`); outputs[id] = actual;
      }));
      ready.forEach(id => done.add(id));
    }
    const wallMs = performance.now() - start;
    assert.equal((await runGit(repo, ["rev-parse", "HEAD"])).stdout, base);
    assert.equal((await runGit(repo, ["status", "--porcelain"])).stdout, "");
    const metrics = service.metrics.query();
    const prepUnits = service.db.prepare("SELECT summary FROM agent_runs WHERE role = 'prep'").all().reduce((sum, row) => sum + Number(row.summary.split(":")[1]), 0);
    const storage = await client.call("workflow.status"); // Query does not record measurements.
    service.metrics.sampleResources({ worktrees: storage.storage.actualWorktrees, artifactBytes: storage.storage.artifactBytes });
    return { scenario, mode, round, correct: true, wallMs: Math.round(wallMs), prepUnits, outputHash: crypto.createHash("sha256").update(JSON.stringify(Object.keys(outputs).sort().map(id => [id, keys.map(key => outputs[id].values[key]), outputs[id].dependencies]))).digest("hex"), metrics: service.metrics.query(), measuredAt: metrics.asOf };
  } finally { await supervisor?.stop(); service?.close(); fs.rmSync(repo, { recursive: true, force: true }); }
}

const samples = [];
for (let round = 0; round < rounds; round++) for (const scenario of selectedScenarios) {
  // Rotate policy order each round to reduce fixed warmup/order bias.
  for (let index = 0; index < selectedModes.length; index++) samples.push(await sample(scenario, selectedModes[(index + round) % selectedModes.length], round + 1));
}
const summaries = selectedScenarios.flatMap(scenario => selectedModes.map(mode => {
  const rows = samples.filter(row => row.scenario === scenario && row.mode === mode); const times = rows.map(row => row.wallMs).sort((a, b) => a - b);
  return { scenario, mode, rounds: rows.length, successRate: rows.filter(row => row.correct).length / rows.length, medianWallMs: times[Math.floor(times.length / 2)], minWallMs: times[0], maxWallMs: times.at(-1), prepUnits: rows.map(row => row.prepUnits) };
}));
console.log(JSON.stringify({ version: 1, workload: "controlled-subprocess-not-llm", platform: `${process.platform}/${process.arch}`, node: process.version, prepUnitMs, actionMs, samples, summaries }, null, 2));
