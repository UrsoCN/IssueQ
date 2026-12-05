import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

export const SMOKE_PLATFORMS = ["none", "opencode", "deepseek-harness", "all"];

export function readSmokeSettings(repoRoot, env = process.env, platformOverride) {
  const envPath = path.join(repoRoot, ".env");
  const fileEnv = fs.existsSync(envPath) ? parseEnv(fs.readFileSync(envPath, "utf8")) : {};
  const value = (key) => env[key] ?? fileEnv[key];
  const platform = (platformOverride ?? value("ISSUEQ_SMOKE_PLATFORM") ?? "none").trim();
  if (!SMOKE_PLATFORMS.includes(platform)) {
    throw new Error(`ISSUEQ_SMOKE_PLATFORM must be one of: ${SMOKE_PLATFORMS.join(", ")}`);
  }
  const model = value("ISSUEQ_SMOKE_MODEL")?.trim() || undefined;
  if (model && !/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("Invalid ISSUEQ_SMOKE_MODEL");
  return {
    platform,
    apiKey: value("DEEPSEEK_API_KEY")?.trim(),
    model,
    commands: {
      opencode: value("ISSUEQ_SMOKE_OPENCODE_COMMAND") ?? value("ISSUEQ_SMOKE_COMMAND") ?? "opencode",
      "deepseek-harness": value("ISSUEQ_SMOKE_DEEPSEEK_COMMAND") ?? "dsh",
    },
  };
}

export function probeVersion(command) {
  return execFileSync(command, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  }).trim();
}

export function planAgentSmoke(settings, probe = probeVersion) {
  const harnesses = [];
  const skipped = [];
  if (settings.platform === "none") return { harnesses, skipped: ["ISSUEQ_SMOKE_PLATFORM=none (disabled)"] };
  if (!settings.apiKey) return { harnesses, skipped: ["DEEPSEEK_API_KEY is missing"] };
  const selected = settings.platform === "all" ? ["opencode", "deepseek-harness"] : [settings.platform];
  for (const platform of selected) {
    const command = settings.commands[platform];
    let version;
    try {
      version = probe(command);
    } catch {
      skipped.push(`${platform}: application unavailable or --version failed`);
      continue;
    }
    const match = version.match(/(?:^|\s)(?:v)?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)/);
    if (!match || (platform === "opencode" && Number(match[1].split(".")[0]) < 2)) {
      skipped.push(`${platform}: ${platform === "opencode" ? "OpenCode v2+ is required" : "unrecognized application version"}`);
      continue;
    }
    harnesses.push({ platform, command, version: match[1] });
  }
  return { harnesses, skipped };
}

export function runReleaseAgentSmoke(repoRoot, { env = process.env, log, probe = probeVersion, execute = execFileSync } = {}) {
  const settings = readSmokeSettings(repoRoot, env);
  const plan = planAgentSmoke(settings, probe);
  for (const reason of plan.skipped) log?.(`Agent smoke skipped: ${reason}`);
  if (plan.harnesses.length === 0) return plan;
  log?.(`Running live agent smoke: ${plan.harnesses.map((h) => `${h.platform} ${h.version}`).join(", ")}`);
  try {
    execute(process.execPath, [path.join(repoRoot, "scripts", "agent-smoke.mjs"), "--platform", settings.platform], {
      cwd: repoRoot,
      env,
      stdio: "inherit",
    });
  } catch {
    throw new Error("Live agent smoke failed; package versions were not synchronized");
  }
  return plan;
}

export function makeRedactor(apiKey) {
  return (value) => {
    let text = String(value);
    if (apiKey) text = text.split(apiKey).join("[REDACTED]");
    return text.replace(/\bsk-[A-Za-z0-9_-]+\b/g, "[REDACTED]");
  };
}

export function createHarnessTemplate(harness, { tempRoot, fixture, model, apiKey }) {
  const common = {
    name: `smoke-${harness.platform}`,
    command: harness.command,
    stdinMode: "none",
    capabilities: ["coding", "qa"],
    outputFormat: "json",
  };
  if (harness.platform === "opencode") {
    const config = {
      enabled_providers: ["issueq-deepseek"],
      model: `issueq-deepseek/${model}`,
      provider: {
        "issueq-deepseek": {
          npm: "@ai-sdk/openai-compatible",
          name: "IssueQ DeepSeek smoke test",
          options: { baseURL: "https://api.deepseek.com/v1", apiKey: "{env:DEEPSEEK_API_KEY}" },
          models: { [model]: { name: model, limit: { context: 128_000, output: 8192 } } },
        },
      },
      permission: {
        read: { "*": "allow", "*.env": "deny", "*.env.*": "deny" },
        edit: "allow",
        bash: "allow",
        external_directory: { "*": "deny", [path.join(fixture, ".issueq", "artifacts", "*")]: "allow" },
      },
    };
    return {
      ...common,
      args: ["run", "--standalone", "--archived", "--agent", "build", "--format", "json", "--model", `issueq-deepseek/${model}`, "{{instructions}}"],
      env: {
        DEEPSEEK_API_KEY: apiKey,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        OPENCODE_CONFIG_DIR: path.join(tempRoot, "config", "opencode"),
        OPENCODE_DISABLE_AUTOUPDATE: "true",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        XDG_CONFIG_HOME: path.join(tempRoot, "config"),
        XDG_DATA_HOME: path.join(tempRoot, "data"),
        XDG_CACHE_HOME: path.join(tempRoot, "cache"),
        XDG_STATE_HOME: path.join(tempRoot, "state"),
      },
    };
  }
  const patchPath = path.join(tempRoot, "harness.patch.yml");
  fs.writeFileSync(patchPath, JSON.stringify([
    { id: "agent-default-model", config: { provider: "deepseek-official", model } },
    { id: "session-title-llm", disabled: true },
    { id: "session-telemetry-otel", disabled: true },
  ], null, 2));
  return {
    ...common,
    args: [
      "headless", "--patch", patchPath, "--json",
      "--permission-mode", "workspace-write", "--approval-policy", "never",
      "--add-dir", path.join(fixture, ".git"),
      "--add-dir", path.join(fixture, ".issueq", "artifacts"),
      "{{instructions}}",
    ],
    env: { DEEPSEEK_API_KEY: apiKey, DSH_HOME: path.join(tempRoot, "dsh"), DSH_TELEMETRY_MODE: "OFF" },
  };
}

export function parseSmokeUsage(text, platform) {
  const total = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let samples = 0;
  for (const line of text.split("\n")) {
    try {
      const event = JSON.parse(line);
      let values;
      if (platform === "opencode" && event.type === "step_finish" && event.part?.tokens) {
        const tokens = event.part.tokens;
        values = { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cacheRead: tokens.cache?.read, cacheWrite: tokens.cache?.write };
      } else if (platform === "deepseek-harness" && event.type === "status" && event.phase === "step_end" && event.usage) {
        const usage = event.usage;
        values = { input: usage.inputTokens, output: usage.outputTokens, reasoning: usage.reasoningTokens, cacheRead: usage.cacheReadTokens, cacheWrite: usage.cacheWriteTokens };
      }
      if (!values) continue;
      samples++;
      for (const [field, value] of Object.entries(values)) if (Number.isFinite(value)) total[field] += value;
    } catch {
      // CLI diagnostics may be interleaved with JSON events.
    }
  }
  return samples ? { ...total, samples } : null;
}
