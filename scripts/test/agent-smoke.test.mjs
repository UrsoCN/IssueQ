import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHarnessTemplate,
  makeRedactor,
  parseSmokeUsage,
  planAgentSmoke,
  readSmokeSettings,
  runReleaseAgentSmoke,
} from "../agent-smoke-support.mjs";

const tempDirs = [];
const fixtureKey = "sk-private-fixture-key";
function fixture(contents = "") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "issueq-smoke-settings-"));
  tempDirs.push(root);
  if (contents) fs.writeFileSync(path.join(root, ".env"), contents);
  return root;
}
const versions = (command) => command === "opencode" ? "opencode v2.4.5" : "0.2.2-rc.5";
afterEach(() => {
  for (const root of tempDirs.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("live smoke configuration and release gate", () => {
  it("defaults to disabled and never probes or executes an app", () => {
    const probe = vi.fn();
    const execute = vi.fn();
    const plan = runReleaseAgentSmoke(fixture(), { env: {}, probe, execute });
    expect(plan.harnesses).toHaveLength(0);
    expect(plan.skipped).toContain("ISSUEQ_SMOKE_PLATFORM=none (disabled)");
    expect(probe).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("honors .env settings, environment overrides and a CLI platform override", () => {
    const root = fixture(`DEEPSEEK_API_KEY=${fixtureKey}\nISSUEQ_SMOKE_PLATFORM=all\nISSUEQ_SMOKE_MODEL=deepseek-flash\n`);
    expect(readSmokeSettings(root, {}).platform).toBe("all");
    const settings = readSmokeSettings(root, { ISSUEQ_SMOKE_PLATFORM: "none", DEEPSEEK_API_KEY: "environment-key" });
    expect(settings.platform).toBe("none");
    expect(settings.apiKey).toBe("environment-key");
    expect(settings.model).toBe("deepseek-flash");
    expect(readSmokeSettings(root, { ISSUEQ_SMOKE_PLATFORM: "none" }, "deepseek-harness").platform).toBe("deepseek-harness");
  });

  it("skips missing credentials before probing an installed app", () => {
    const probe = vi.fn();
    const execute = vi.fn();
    const plan = runReleaseAgentSmoke(fixture("ISSUEQ_SMOKE_PLATFORM=all\n"), { env: {}, probe, execute });
    expect(plan.skipped).toContain("DEEPSEEK_API_KEY is missing");
    expect(probe).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects unsupported platforms before any release smoke subprocess", () => {
    const execute = vi.fn();
    expect(() => runReleaseAgentSmoke(fixture("ISSUEQ_SMOKE_PLATFORM=typo\n"), { env: {}, execute })).toThrow("ISSUEQ_SMOKE_PLATFORM must be one of");
    expect(execute).not.toHaveBeenCalled();
  });

  it("requires OpenCode v2 and can still run the available Harness in all mode", () => {
    const settings = readSmokeSettings(fixture(`DEEPSEEK_API_KEY=${fixtureKey}\nISSUEQ_SMOKE_PLATFORM=all\n`), {});
    const plan = planAgentSmoke(settings, (command) => command === "opencode" ? "1.19.6" : versions(command));
    expect(plan.harnesses.map((h) => h.platform)).toEqual(["deepseek-harness"]);
    expect(plan.skipped[0]).toContain("OpenCode v2+ is required");
  });

  it("reports unavailable applications without treating them as a passed smoke", () => {
    const settings = readSmokeSettings(fixture(`DEEPSEEK_API_KEY=${fixtureKey}\nISSUEQ_SMOKE_PLATFORM=opencode\n`), {});
    const plan = planAgentSmoke(settings, () => { throw new Error("ENOENT"); });
    expect(plan.harnesses).toHaveLength(0);
    expect(plan.skipped[0]).toContain("application unavailable");
  });

  it("runs configured available apps without placing a credential in arguments or logs", () => {
    const root = fixture(`DEEPSEEK_API_KEY=${fixtureKey}\nISSUEQ_SMOKE_PLATFORM=all\n`);
    const execute = vi.fn();
    const messages = [];
    const plan = runReleaseAgentSmoke(root, { env: {}, probe: versions, execute, log: (line) => messages.push(line) });
    expect(plan.harnesses).toHaveLength(2);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][1]).toEqual([path.join(root, "scripts", "agent-smoke.mjs"), "--platform", "all"]);
    expect(JSON.stringify(execute.mock.calls[0][1]) + messages.join("\n")).not.toContain(fixtureKey);
  });

  it("propagates live-test failure so release stops before version synchronization", () => {
    const root = fixture(`DEEPSEEK_API_KEY=${fixtureKey}\nISSUEQ_SMOKE_PLATFORM=opencode\n`);
    expect(() => runReleaseAgentSmoke(root, {
      env: {}, probe: versions,
      execute: () => { throw new Error("worker failed"); },
    })).toThrow("Live agent smoke failed; package versions were not synchronized");
  });
});

describe("harness isolation and usage formats", () => {
  it("uses a private OpenCode v2 server and an isolated credential reference", () => {
    const root = fixture();
    const template = createHarnessTemplate({ platform: "opencode", command: "opencode" }, { tempRoot: root, fixture: path.join(root, "repo"), model: "deepseek-flash", apiKey: fixtureKey });
    expect(template.args).toContain("--standalone");
    expect(template.args).not.toContain("--pure");
    expect(template.env.OPENCODE_CONFIG_CONTENT).not.toContain(fixtureKey);
    expect(template.env.DEEPSEEK_API_KEY).toBe(fixtureKey);
    expect(template.env.XDG_DATA_HOME).toBe(path.join(root, "data"));
  });

  it("isolates dsh configuration and grants shared Git metadata plus QA report storage", () => {
    const root = fixture();
    const repo = path.join(root, "repo");
    const template = createHarnessTemplate({ platform: "deepseek-harness", command: "dsh" }, { tempRoot: root, fixture: repo, model: "deepseek-flash", apiKey: fixtureKey });
    expect(template.args).toContain("headless");
    expect(template.args).toContain(path.join(repo, ".git"));
    expect(template.args).toContain(path.join(repo, ".issueq", "artifacts"));
    expect(template.env.DSH_HOME).toBe(path.join(root, "dsh"));
    const patch = fs.readFileSync(template.args[template.args.indexOf("--patch") + 1], "utf8");
    expect(patch).toContain("deepseek-official");
    expect(patch).toContain("deepseek-flash");
    expect(patch).not.toContain(fixtureKey);
  });

  it("counts only step usage in each harness and does not report missing usage as zero", () => {
    const opencode = JSON.stringify({ type: "step_finish", part: { tokens: { input: 10, output: 4, cache: { read: 6 } } } });
    expect(parseSmokeUsage(opencode, "opencode")).toMatchObject({ input: 10, output: 4, cacheRead: 6, samples: 1 });
    const dsh = [
      { type: "status", phase: "step_end", usage: { inputTokens: 20, outputTokens: 5, reasoningTokens: 2 } },
      { type: "status", phase: "turn_end", usage: { inputTokens: 20, outputTokens: 5 } },
    ].map((event) => JSON.stringify(event)).join("\n");
    expect(parseSmokeUsage(dsh, "deepseek-harness")).toMatchObject({ input: 20, output: 5, reasoning: 2, samples: 1 });
    expect(parseSmokeUsage("ordinary diagnostic\n{}", "opencode")).toBeNull();
  });

  it("redacts credentials from error and diagnostic output", () => {
    expect(makeRedactor(fixtureKey)(`key=${fixtureKey}; another=sk-other-key`)).toBe("key=[REDACTED]; another=[REDACTED]");
  });
});
