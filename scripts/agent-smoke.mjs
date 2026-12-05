#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  createHarnessTemplate,
  makeRedactor,
  parseSmokeUsage,
  planAgentSmoke,
  readSmokeSettings,
} from "./agent-smoke-support.mjs";
import { IssueQService } from "../packages/core/dist/index.js";
import { getHeadCommit, resolveRef, runGit } from "../packages/git/dist/index.js";
import { QAReportSchema } from "../packages/protocol/dist/index.js";
import {
  AdapterRegistry,
  CliAgentAdapter,
  DaemonClient,
  SupervisorDaemon,
} from "../packages/runtime/dist/index.js";

// Opt-in live test: ISSUEQ_SMOKE_PLATFORM=opencode|deepseek-harness|all.
// Credentials stay in memory and the child environment; no fixture contains .env.
const repoRoot = path.resolve(import.meta.dirname, "..");
const timeoutMs = 240_000;
let redact = makeRedactor();

function log(message) {
  process.stdout.write(`[agent-smoke] ${redact(message)}\n`);
}

function usageFromLog(logPath, platform) {
  return logPath && fs.existsSync(logPath)
    ? parseSmokeUsage(fs.readFileSync(logPath, "utf8"), platform)
    : null;
}

function safeDiagnostics(logPath) {
  if (!logPath || !fs.existsSync(logPath)) return "No worker log available";
  return redact(fs.readFileSync(logPath, "utf8")).slice(-5000);
}

async function waitForRun(client, runId, taskId, expectedTaskStatus, label) {
  const deadline = Date.now() + timeoutMs + 10_000;
  let lastProgressAt = Date.now();
  while (Date.now() < deadline) {
    const run = await client.call("run.status", { runId });
    const task = await client.call("task.get", { taskId });
    if (run.status === "COMPLETED" && task.status === expectedTaskStatus &&
      (await client.call("workflow.status")).daemon.activeRuns === 0) return run;
    if (["FAILED", "TIMEOUT", "CANCELLED"].includes(run.status)) {
      throw new Error(`${run.status}: ${run.summary}\n${safeDiagnostics(run.logPath)}`);
    }
    if (run.status === "COMPLETED" && ["ACTION_READY", "BLOCKED", "QA_FAILED", "CANCELLED"].includes(task.status)) {
      throw new Error(`Task ended in ${task.status}\n${safeDiagnostics(run.logPath)}`);
    }
    if (Date.now() - lastProgressAt >= 15_000) {
      log(`${label}: run=${run.status}, task=${task.status}`);
      lastProgressAt = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const run = await client.call("run.status", { runId });
  throw new Error(`Timed out waiting for ${expectedTaskStatus}\n${safeDiagnostics(run.logPath)}`);
}

async function runHarnessSmoke(harness, settings, model) {
  const startedAt = Date.now();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `issueq-live-agent-${harness.platform}-`));
  const fixture = path.join(tempRoot, "repo");
  const logHarness = (message) => log(`[${harness.platform} ${harness.version}] ${message}`);
  let supervisor;
  try {
    fs.mkdirSync(fixture);
    await runGit(fixture, ["init"]);
    await runGit(fixture, ["config", "user.email", "smoke@issueq.local"]);
    await runGit(fixture, ["config", "user.name", "IssueQ Live Smoke"]);
    fs.writeFileSync(path.join(fixture, ".gitignore"), ".issueq/\n.opencode/\n");
    fs.writeFileSync(path.join(fixture, "sum.mjs"), "export function sum(a, b) { return a - b; }\n");
    fs.writeFileSync(path.join(fixture, "sum.test.mjs"), [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { sum } from "./sum.mjs";',
      'test("adds positive numbers", () => assert.equal(sum(2, 3), 5));',
      'test("adds negative numbers", () => assert.equal(sum(-2, -3), -5));',
      'test("adds fractions", () => assert.equal(sum(0.5, 0.25), 0.75));',
      "",
    ].join("\n"));
    await runGit(fixture, ["add", ".gitignore", "sum.mjs", "sum.test.mjs"]);
    await runGit(fixture, ["commit", "-m", "test: seed failing sum fixture"]);
    const baseCommit = await getHeadCommit(fixture);
    const { service } = IssueQService.initWorkspace(fixture, { headCommit: baseCommit });
    service.close();

    const template = createHarnessTemplate(harness, { tempRoot, fixture, model, apiKey: settings.apiKey });
    const registry = new AdapterRegistry();
    registry.register(new CliAgentAdapter(template));
    supervisor = new SupervisorDaemon({ repoRoot: fixture, adapters: registry, scheduler: { enabled: false } });
    await supervisor.start();
    const client = DaemonClient.forRepo(fixture);
    const task = await client.call("task.create", {
      id: "LIVE-SUM",
      title: "Fix sum implementation",
      acceptanceCriteria: ["All three existing Node tests pass", "Only sum.mjs is changed"],
    });
    const coding = await client.call("run.spawn", {
      taskId: task.id,
      adapter: template.name,
      timeoutMs,
      instructions: [
        "Work only in this assigned Git worktree. Fix sum.mjs so sum(a, b) adds the two numbers.",
        "Read sum.mjs and sum.test.mjs, change only sum.mjs, run node --test sum.test.mjs, then git add sum.mjs and git commit -m 'fix: add numbers correctly'.",
        "Do not edit tests, contact any service, inspect credentials or print environment variables. Finish after creating the commit.",
      ].join("\n"),
    });
    logHarness(`Coding worker started; pid_present=${Boolean(coding.pid)}`);
    const codingResult = await waitForRun(client, coding.id, task.id, "QA_PENDING", `${harness.platform} coding`);
    assert.notEqual(codingResult.outputCommit, baseCommit);
    assert.equal(await resolveRef(fixture, `refs/issueq/runs/${coding.id}`), codingResult.outputCommit);
    const changed = await runGit(fixture, ["diff", "--name-only", baseCommit, codingResult.outputCommit]);
    assert.equal(changed.stdout.trim(), "sum.mjs");
    execFileSync(process.execPath, ["--test", "sum.test.mjs"], { cwd: codingResult.worktreePath, stdio: "pipe", timeout: 10_000 });
    logHarness("Coding completed; captured commit and independently verified all 3 tests");

    const submission = await client.call("qa.submit", {
      taskId: task.id,
      adapter: template.name,
      timeoutMs,
      instructions: [
        "You are an independent QA worker in a separate Git worktree at the target commit.",
        "Read sum.mjs and sum.test.mjs, run node --test sum.test.mjs, and verify sum performs addition for all three cases.",
        "Do not modify source or tests and do not create a commit. Do not inspect credentials, print environment variables or contact services.",
        "Write a single JSON object with verdict (PASSED, FAILED or INCONCLUSIVE), summary and defects (array) to process.env.ISSUEQ_QA_REPORT_PATH using Node fs. Use PASSED only if all tests pass. Finish after writing the report.",
      ].join("\n"),
    });
    logHarness("Independent QA worker started");
    const qaResult = await waitForRun(client, submission.agentRun.id, task.id, "QA_PASSED", `${harness.platform} qa`);
    const qa = await client.call("qa.get", { qaRunId: submission.qaRun.id });
    assert.equal(qa.status, "PASSED");
    assert.equal(qa.targetCommit, codingResult.outputCommit);
    assert.ok(qa.reportPath, "QA must produce a structured report; exit code alone is insufficient");
    assert.equal(QAReportSchema.parse(JSON.parse(fs.readFileSync(qa.reportPath, "utf8"))).verdict, "PASSED");
    assert.notEqual(qaResult.worktreePath, codingResult.worktreePath);
    assert.equal(await getHeadCommit(fixture), baseCommit);
    const mainStatus = await runGit(fixture, ["status", "--porcelain"]);
    assert.equal(mainStatus.stdout, "");
    assert.equal(fs.readFileSync(path.join(fixture, "sum.mjs"), "utf8"), "export function sum(a, b) { return a - b; }\n");
    const completion = await client.call("completion.list", { taskId: task.id });
    assert.equal(completion.length, 1);
    assert.equal(completion[0].qaStatus, "PASSED");
    const state = await client.call("workflow.status");
    assert.equal(state.activeRuns.length, 0);
    assert.equal(state.scoreboard.roles.coding.active, 0);
    assert.equal(state.scoreboard.roles.qa.active, 0);
    log(JSON.stringify({
      result: "PASSED",
      harness: harness.platform,
      version: harness.version,
      provider: "DeepSeek",
      model,
      coding: codingResult.status,
      qa: qa.status,
      tests: 3,
      mainUnchanged: true,
      elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
      tokenUsage: { coding: usageFromLog(codingResult.logPath, harness.platform), qa: usageFromLog(qaResult.logPath, harness.platform) },
    }));
  } finally {
    try {
      if (supervisor) await supervisor.stop();
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: { platform: { type: "string" }, check: { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) {
    log("Usage: node scripts/agent-smoke.mjs [--platform none|opencode|deepseek-harness|all] [--check]");
    return;
  }
  const settings = readSmokeSettings(repoRoot, process.env, values.platform);
  redact = makeRedactor(settings.apiKey);
  const plan = planAgentSmoke(settings);
  for (const reason of plan.skipped) log(`SKIPPED: ${reason}`);
  for (const harness of plan.harnesses) log(`Ready: ${harness.platform} ${harness.version}`);
  if (values.check || plan.harnesses.length === 0) return;

  // Verify authentication without exposing response bodies or request headers.
  const response = await fetch("https://api.deepseek.com/models", {
    headers: { Authorization: `Bearer ${settings.apiKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`DeepSeek authentication/model discovery returned HTTP ${response.status}`);
  const models = await response.json();
  const available = Array.isArray(models.data)
    ? models.data.map((entry) => entry.id).filter((id) => typeof id === "string" && /^[A-Za-z0-9._-]+$/.test(id))
    : [];
  const model = settings.model ?? ["deepseek-flash", "deepseek-v4-flash", "deepseek-chat", "deepseek-v4-pro", "deepseek-reasoner"].find((id) => available.includes(id));
  if (!model || !available.includes(model)) throw new Error("Set ISSUEQ_SMOKE_MODEL to one of the account's available model IDs");
  log(`Authenticated; model=${model}; starting isolated Coding -> QA tests`);
  const failed = [];
  for (const harness of plan.harnesses) {
    try {
      await runHarnessSmoke(harness, settings, model);
    } catch (error) {
      log(`${harness.platform} FAILED: ${error.message}`);
      failed.push(harness.platform);
    }
  }
  if (failed.length) throw new Error(`Agent smoke failed for: ${failed.join(", ")}`);
  log(`All ${plan.harnesses.length} selected available harness(es) passed`);
}

main().catch((error) => {
  process.stderr.write(`[agent-smoke] FAILED: ${redact(error.message)}\n`);
  process.exitCode = 1;
});
