// Controlled real subprocess, NOT an LLM. No fabricated Token/cost report.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { runGit } from "../packages/git/dist/index.js";
import { keys, workload } from "./workload.mjs";

const taskId = process.env.ISSUEQ_TASK_ID;
const workspace = process.env.ISSUEQ_WORKSPACE;
const mode = process.env.ISSUEQ_BENCH_MODE;
const spec = workload(process.env.ISSUEQ_BENCH_SCENARIO);
const read = (name) => fs.readFileSync(name, "utf8");
if (process.env.ISSUEQ_ROLE === "prep") {
  const context = process.env.ISSUEQ_REPREPARE_INPUT_PATH ? JSON.parse(read(process.env.ISSUEQ_REPREPARE_INPUT_PATH)) : null;
  const selected = context?.invalidKeys ?? keys;
  const artifacts = [];
  for (const key of selected) {
    await delay(Number(process.env.ISSUEQ_BENCH_PREP_UNIT_MS));
    const resourceUri = `data/${taskId}/${key}.txt`;
    const deferred = mode === "deferred" && key === "hint";
    const contentPath = path.join(workspace, `${key}.plan.json`);
    fs.writeFileSync(contentPath, JSON.stringify({ key, value: deferred ? "DEFERRED" : read(path.join(workspace, resourceUri)) }));
    artifacts.push({ ...(mode !== "eager" && mode !== "baseline" ? { logicalKey: key, dependsOn: [], read_set: [{ resourceUri, readPolicy: deferred ? "deferred" : "selective" }] } : {}), kind: "plan", contentPath });
  }
  fs.writeFileSync(process.env.ISSUEQ_PREP_MANIFEST_PATH, JSON.stringify({ snapshotId: process.env.ISSUEQ_BASE_SNAPSHOT_ID, artifacts,
    read_set: mode === "eager" || mode === "baseline" ? keys.map(key => ({ resourceUri: `data/${taskId}/${key}.txt`, readPolicy: "eager" })) : [],
    ...(context ? { mode: "patch", expectedHeads: context.expectedHeads } : {}) }));
  console.log(JSON.stringify({ summary: `prep-units:${selected.length}` }));
} else {
  await delay(Number(process.env.ISSUEQ_BENCH_ACTION_MS));
  const values = {};
  if (taskId === "A") for (const key of keys) values[key] = read(path.join(workspace, `data/${taskId}/${key}.txt`));
  else {
    const input = JSON.parse(read(process.env.ISSUEQ_ACTION_INPUT_PATH));
    for (const artifact of input.artifacts) {
      const plan = JSON.parse(read(artifact.contentPath));
      const uri = `data/${taskId}/${plan.key}.txt`;
      const fresh = input.deferredResources.find(resource => resource.resourceUri === uri);
      values[plan.key] = plan.value === "DEFERRED" ? read(fresh.contentPath) : plan.value;
      assert.equal(values[plan.key], read(path.join(workspace, uri)), "Action consumed stale plan bytes");
    }
    for (const dependency of spec.dependencies[taskId]) assert.deepEqual(JSON.parse(read(path.join(workspace, `results/${dependency}.json`))), spec.expected[dependency]);
  }
  const output = { taskId, values, dependencies: spec.dependencies[taskId] };
  assert.deepEqual(output, spec.expected[taskId]);
  if (process.env.ISSUEQ_BENCH_CORRUPT === "1" && taskId === "D") output.values.left = "CORRUPTED";
  fs.mkdirSync(path.join(workspace, "results"), { recursive: true });
  fs.writeFileSync(path.join(workspace, `results/${taskId}.json`), JSON.stringify(output));
  for (const [file, content] of Object.entries(spec.changes[taskId])) fs.writeFileSync(path.join(workspace, file), content);
  await runGit(workspace, ["add", "data", "results"]);
  await runGit(workspace, ["commit", "-m", `benchmark ${taskId}`]);
  console.log(JSON.stringify({ summary: `checked-action:${taskId}` }));
}
