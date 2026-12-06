import { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  CliAdapterTemplateSchema,
  CiCommandSchema,
  IssueQError,
  QAReportSchema,
  PreparedManifestSchema,
  TokenUsageSchema,
  type AgentRole,
  type ActionInputManifest,
  type RepairInputManifest,
  type CliAdapterTemplateInput,
  type PreparedManifestInput,
  type QAVerdict,
  type QAReport,
} from "@issueq/protocol";
import { spawnManagedWorker } from "./managed-worker.js";
import { terminateProcessTree } from "./process-utils.js";
import { createStdoutTail } from "./stdout-tail.js";

export interface AgentRequest {
  runId: string;
  taskId: string;
  role: AgentRole;
  workspace: string;
  baseCommit: string | null;
  snapshotId?: string;
  actionInput?: ActionInputManifest;
  repairInput?: RepairInputManifest;
  instructions: string;
  timeoutMs: number;
  logPath: string;
  env?: Record<string, string>;
}

export interface AgentRunResult {
  costUsd?: number;
  exitCode: number;
  timedOut?: boolean;
  summary: string;
  outputCommit?: string | null;
  artifacts?: Array<{ kind: string; path: string }>;
  tokenUsage?: { input: number; output: number };
  rawLogPath: string;
}

export interface AgentRunHandle {
  pid?: number;
  done: Promise<AgentRunResult>;
  cancel(): Promise<void>;
  /** Called only after Supervisor persists PID and the corresponding Task / QA state. */
  activate?(beforeExecute?: () => void | Promise<void>): Promise<void>;
}

export interface AgentAdapter {
  readonly name: string;
  /** Command adapters must not have natural-language guidance appended to executable input. */
  readonly instructionsFormat?: "prompt" | "command";
  readonly capabilities: readonly AgentRole[];
  start(req: AgentRequest): Promise<AgentRunHandle>;
}

export function withPreparationGuidance(req: AgentRequest): AgentRequest {
  const report = req.env?.["ISSUEQ_PREP_MANIFEST_PATH"];
  if (req.role !== "prep" || !report || req.instructions.includes("\n\nIssueQ Preparation contract:")) return req;
  const partial = req.env?.["ISSUEQ_REPREPARE_INPUT_PATH"];
  return { ...req, instructions: `${req.instructions}\n\nIssueQ Preparation contract: keep repository sources read-only in the assigned worktree. Write a valid Preparation report with snapshotId ${req.snapshotId ?? "from ISSUEQ_BASE_SNAPSHOT_ID"} to ${report}; declare artifacts and read_set with the actual resources you read.${partial ? ` Read the partial Reprepare input at ${partial}. Preserve its expectedHeads and retained versions, recompute only invalidKeys, and return a patch report bound to that input.` : ""}` };
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  get(name: string): AgentAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) {
      throw new IssueQError("ADAPTER_ERROR", `Unknown agent adapter: ${name}`, {
        adapter: name,
        available: [...this.adapters.keys()],
      });
    }
    return adapter;
  }

  list(): string[] {
    return [...this.adapters.keys()];
  }
}

export interface MockAdapterOptions {
  delayMs?: number;
  delayForTask?: (req: AgentRequest) => number;
  shouldFail?: boolean;
  simulateTimeout?: boolean;
  qaVerdict?: QAVerdict;
  prepManifestForTask?: (
    req: AgentRequest,
  ) => PreparedManifestInput | Promise<PreparedManifestInput>;
  onStart?: (req: AgentRequest) => Promise<void> | void;
}

export class MockAdapter implements AgentAdapter {
  readonly name = "mock";
  readonly capabilities: readonly AgentRole[] = [
    "planner",
    "prep",
    "coding",
    "qa",
    "repair",
    "integrator",
  ];

  private readonly delayMs: number;
  private readonly delayForTask?: (req: AgentRequest) => number;
  private readonly shouldFail: boolean;
  private readonly simulateTimeout: boolean;
  private readonly qaVerdict?: QAVerdict;
  private readonly prepManifestForTask?: (
    req: AgentRequest,
  ) => PreparedManifestInput | Promise<PreparedManifestInput>;
  private readonly onStart?: (req: AgentRequest) => Promise<void> | void;

  constructor(options: MockAdapterOptions = {}) {
    this.delayMs = options.delayMs ?? 50;
    this.delayForTask = options.delayForTask;
    this.shouldFail = options.shouldFail ?? false;
    this.simulateTimeout = options.simulateTimeout ?? false;
    this.qaVerdict = options.qaVerdict;
    this.prepManifestForTask = options.prepManifestForTask;
    this.onStart = options.onStart;
  }

  async start(req: AgentRequest): Promise<AgentRunHandle> {
    fs.mkdirSync(path.dirname(req.logPath), { recursive: true });
    fs.writeFileSync(
      req.logPath,
      `[mock] starting run=${req.runId} task=${req.taskId} role=${req.role} workspace=${req.workspace}\n`,
      "utf8",
    );

    let cancelled = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let resolveDone!: (res: AgentRunResult) => void;

    const done = new Promise<AgentRunResult>((resolve) => {
      resolveDone = resolve;
    });

    const settle = (res: AgentRunResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveDone(res);
    };

    const requestedDelay = this.delayForTask
      ? this.delayForTask(req)
      : this.delayMs;
    const effectiveDelay = this.simulateTimeout
      ? Math.min(requestedDelay, req.timeoutMs)
      : requestedDelay;

    timer = setTimeout(() => {
      if (cancelled || settled) return;
      void (async () => {
        try {
          if (this.onStart) {
            await this.onStart(req);
          }

          if (this.simulateTimeout) {
            const summary = `Mock ${req.role} timed out for ${req.taskId}`;
            fs.appendFileSync(req.logPath, `[mock] ${summary}\n`, "utf8");
            settle({
              exitCode: 124,
              timedOut: true,
              summary,
              rawLogPath: req.logPath,
            });
            return;
          }

          if (
            req.role === "qa" &&
            this.qaVerdict &&
            req.env?.["ISSUEQ_QA_REPORT_PATH"]
          ) {
            const reportPath = req.env["ISSUEQ_QA_REPORT_PATH"];
            fs.mkdirSync(path.dirname(reportPath), { recursive: true });
            fs.writeFileSync(
              reportPath,
              JSON.stringify(
                {
                  verdict: this.qaVerdict,
                  summary: `Mock QA verdict=${this.qaVerdict} for ${req.taskId}`,
                },
                null,
                2,
              ) + "\n",
              "utf8",
            );
          }

          if (
            req.role === "prep" &&
            req.env?.["ISSUEQ_PREP_MANIFEST_PATH"]
          ) {
            const manifest = PreparedManifestSchema.parse({ snapshotId: req.snapshotId, ...await this.prepManifestForTask?.(req) });
            const manifestPath = req.env["ISSUEQ_PREP_MANIFEST_PATH"];
            fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
            fs.writeFileSync(
              manifestPath,
              JSON.stringify(manifest, null, 2) + "\n",
              "utf8",
            );
          }

          const exitCode = this.shouldFail ? 1 : 0;
          const summary = this.shouldFail
            ? `Mock ${req.role} failed for ${req.taskId}`
            : `Mock ${req.role} completed for ${req.taskId}`;
          fs.appendFileSync(req.logPath, `[mock] ${summary}\n`, "utf8");
          settle({
            exitCode,
            summary,
            outputCommit: null,
            rawLogPath: req.logPath,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          fs.appendFileSync(req.logPath, `[mock-error] ${message}\n`, "utf8");
          settle({
            exitCode: 1,
            summary: `Mock ${req.role} error: ${message}`,
            rawLogPath: req.logPath,
          });
        }
      })();
    }, effectiveDelay);

    return {
      done,
      async cancel() {
        if (cancelled || settled) return;
        cancelled = true;
        fs.appendFileSync(
          req.logPath,
          `[mock] cancelled run=${req.runId}\n`,
          "utf8",
        );
        settle({
          exitCode: 130,
          summary: `Mock run ${req.runId} cancelled`,
          rawLogPath: req.logPath,
        });
      },
    };
  }
}

export interface ProcessTerminationOptions {
  killGraceMs?: number;
}

async function killChildWithEscalation(child: ChildProcess, killGraceMs: number): Promise<void> {
  if (child.pid) await terminateProcessTree(child.pid, { graceMs: killGraceMs });
  else child.kill("SIGKILL");
}

export class ShellAdapter implements AgentAdapter {
  readonly instructionsFormat = "command" as const;
  readonly name = "shell";
  readonly capabilities: readonly AgentRole[] = [
    "coding",
    "prep",
    "qa",
    "repair",
    "integrator",
  ];

  private readonly killGraceMs: number;

  private readonly argv?: readonly string[];

  constructor(options: ProcessTerminationOptions & { argv?: readonly string[] } = {}) {
    this.killGraceMs = options.killGraceMs ?? 1500;
    this.argv = options.argv;
  }

  async start(req: AgentRequest): Promise<AgentRunHandle> {
    if (!this.argv && !req.instructions.trim()) {
      throw new IssueQError(
        "INVALID_INPUT",
        "ShellAdapter requires a command in instructions",
      );
    }

    fs.mkdirSync(path.dirname(req.logPath), { recursive: true });
    const logStream = fs.createWriteStream(req.logPath, { flags: "a" });

    const { child, activate } = spawnManagedWorker(req, this.argv?.[0] ?? "sh", this.argv ? [...this.argv.slice(1)] : ["-lc", req.instructions],
      { ...process.env, ...req.env }, "ignore");

    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);

    let settled = false;
    let timedOut = false;
    let termination: Promise<void> | undefined;
    let logFailure: Error | undefined;

    const done = new Promise<AgentRunResult>((resolve) => {
      const timeout = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        logStream.write(
          `\n[shell-timeout] run=${req.runId} exceeded ${req.timeoutMs}ms, sending SIGTERM\n`,
        );
        termination = killChildWithEscalation(
          child,
          this.killGraceMs,
        );
      }, req.timeoutMs);
      timeout.unref();

      const finish = async (result: AgentRunResult) => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        try { await (termination ?? killChildWithEscalation(child, this.killGraceMs)); }
        catch (error) { result = { ...result, exitCode: 1, summary: `Shell termination failed: ${(error as Error).message}` }; }
        await new Promise<void>(complete => {
          if (logStream.destroyed) complete();
          else { const finished = () => complete(); logStream.once("error", finished); logStream.end(finished); }
        });
        resolve(logFailure ? { ...result, exitCode: 1, summary: `Cannot persist Shell log: ${logFailure.message}` } : result);
      };

      logStream.on("error", error => {
        logFailure = error;
        void finish({ exitCode: 1, summary: `Cannot persist Shell log: ${error.message}`, rawLogPath: req.logPath });
      });

      child.on("close", (code, signal) => {
        const exitCode = code ?? (timedOut ? 124 : signal ? 128 : 1);
        const summary = timedOut
          ? `Shell command timed out after ${req.timeoutMs}ms${signal ? ` (signal=${signal})` : ""}`
          : exitCode === 0
            ? "Shell command succeeded (exit 0)"
            : `Shell command exited with code=${exitCode}${signal ? ` signal=${signal}` : ""}`;
        finish({
          exitCode,
          ...(timedOut ? { timedOut: true } : {}),
          summary,
          rawLogPath: req.logPath,
        });
      });

      child.on("error", (err) => {
        logStream.write(`\n[shell-error] ${err.message}\n`);
        finish({
          exitCode: 1,
          summary: `Shell spawn failed: ${err.message}`,
          rawLogPath: req.logPath,
        });
      });
    });

    return {
      pid: child.pid,
      activate,
      done,
      cancel: async () => {
        if (settled) { await done; return; }
        logStream.write(`\n[shell-cancel] cancelling run=${req.runId}\n`);
        const cancellation = termination ??= killChildWithEscalation(
          child,
          this.killGraceMs,
        );
        await Promise.race([
          done,
          new Promise<void>((resolve) => {
            const cap = setTimeout(resolve, this.killGraceMs + 500);
            cap.unref();
          }),
        ]);
        await cancellation;
      },
    };
  }
}

/** Reuses durable process lifecycle, but argv is executed literally without a shell or prompt rendering. */
export class CiAdapter implements AgentAdapter {
  readonly name = "integration-ci";
  readonly capabilities: readonly AgentRole[] = ["integrator"];
  private readonly processAdapter: ShellAdapter;
  constructor(argv: readonly string[], options: ProcessTerminationOptions = {}) {
    this.processAdapter = new ShellAdapter({ ...options, argv: CiCommandSchema.parse([...argv]) });
  }
  start(req: AgentRequest): Promise<AgentRunHandle> { return this.processAdapter.start(req); }
}

interface ParsedCliOutput {
  costUsd?: number;
  qaReport?: QAReport;
  summary?: string;
  verdict?: QAVerdict;
  outputCommit?: string | null;
  artifacts?: Array<{ kind: string; path: string }>;
  tokenUsage?: { input: number; output: number };
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseStructuredCliOutput(stdout: string): ParsedCliOutput | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  let obj = tryParseJsonObject(trimmed);
  if (!obj) {
    const lines = trimmed.split("\n").reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith("{") && candidate.endsWith("}")) {
        obj = tryParseJsonObject(candidate);
        if (obj) break;
      }
    }
  }
  if (!obj) return null;

  const result: ParsedCliOutput = {};
  if (typeof obj["summary"] === "string") {
    result.summary = obj["summary"];
  }
  if (typeof obj["outputCommit"] === "string") {
    result.outputCommit = obj["outputCommit"];
  }
  if (typeof obj["verdict"] === "string") {
    const parsedReport = QAReportSchema.safeParse(obj);
    if (parsedReport.success) {
      result.verdict = parsedReport.data.verdict;
      result.qaReport = parsedReport.data;
    }
  }
  if (Array.isArray(obj["artifacts"])) {
    const validArtifacts: Array<{ kind: string; path: string }> = [];
    for (const item of obj["artifacts"]) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>)["kind"] === "string" &&
        typeof (item as Record<string, unknown>)["path"] === "string"
      ) {
        validArtifacts.push({
          kind: (item as Record<string, unknown>)["kind"] as string,
          path: (item as Record<string, unknown>)["path"] as string,
        });
      }
    }
    if (validArtifacts.length > 0) {
      result.artifacts = validArtifacts;
    }
  }
  const usage = obj["tokenUsage"];
  if (usage && typeof usage === "object" && !Array.isArray(usage)) {
    const parsed = TokenUsageSchema.safeParse(usage);
    if (parsed.success) result.tokenUsage = parsed.data;
  }
  if (typeof obj["costUsd"] === "number" && Number.isFinite(obj["costUsd"]) && obj["costUsd"] >= 0) result.costUsd = obj["costUsd"];

  return result;
}

const DEFAULT_CLI_CAPABILITIES: readonly AgentRole[] = [
  "planner",
  "prep",
  "coding",
  "qa",
  "repair",
  "integrator",
];

export class CliAgentAdapter implements AgentAdapter {
  readonly name: string;
  readonly capabilities: readonly AgentRole[];

  private readonly command: string;
  private readonly argsTemplate: readonly string[];
  private readonly stdinMode: "instructions" | "none";
  private readonly extraEnv: Record<string, string>;
  private readonly outputFormat: "text" | "json";
  private readonly killGraceMs: number;

  constructor(rawConfig: CliAdapterTemplateInput) {
    const config = CliAdapterTemplateSchema.parse(rawConfig);
    this.name = config.name;
    this.command = config.command;
    this.argsTemplate = config.args;
    const hasInstructionsArg = config.args.some((arg) =>
      arg.includes("{{instructions}}"),
    );
    this.stdinMode =
      config.stdinMode ?? (hasInstructionsArg ? "none" : "instructions");
    this.capabilities = config.capabilities ?? DEFAULT_CLI_CAPABILITIES;
    this.extraEnv = config.env ?? {};
    this.outputFormat = config.outputFormat;
    this.killGraceMs = config.killGraceMs ?? 2000;
  }

  private renderArgs(req: AgentRequest): string[] {
    const replacements: Record<string, string> = {
      "{{instructions}}": req.instructions,
      "{{workspace}}": req.workspace,
      "{{taskId}}": req.taskId,
      "{{runId}}": req.runId,
      "{{role}}": req.role,
      "{{logPath}}": req.logPath,
      "{{baseCommit}}": req.baseCommit ?? "",
      "{{qaReportPath}}": req.env?.["ISSUEQ_QA_REPORT_PATH"] ?? "",
    };

    return this.argsTemplate.map((arg) => {
      let rendered = arg;
      for (const [token, value] of Object.entries(replacements)) {
        if (rendered.includes(token)) {
          rendered = rendered.split(token).join(value);
        }
      }
      return rendered;
    });
  }

  async start(req: AgentRequest): Promise<AgentRunHandle> {
    fs.mkdirSync(path.dirname(req.logPath), { recursive: true });
    const logStream = fs.createWriteStream(req.logPath, { flags: "a" });
    req = withPreparationGuidance(req);
    if (req.actionInput) req = { ...req, instructions: `${req.instructions}\n\nRead the validated Action input manifest at ${req.env?.["ISSUEQ_ACTION_INPUT_PATH"]}. Consume its artifacts, check assumptions, and use refreshed deferredResources from this Action snapshot before implementing.` };
    if (req.repairInput) req = { ...req, instructions: `${req.instructions}\n\nRead the Repair input manifest at ${req.env?.["ISSUEQ_REPAIR_INPUT_PATH"]}. Verify targetCommit matches this worktree, address the persisted QA defects and acceptance criteria, and commit the repair only in the assigned workspace.` };
    const renderedArgs = this.renderArgs(req);

    const { child, activate } = spawnManagedWorker(req, this.command, renderedArgs,
      { ...process.env, ...this.extraEnv, ...req.env, ISSUEQ_DURABLE_STDOUT: "1" }, "pipe");

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Child may exit before consuming stdin
      });
      if (this.stdinMode === "instructions" && req.instructions) {
        child.stdin.write(req.instructions);
      }
      child.stdin.end();
    }

    const stdoutTail = createStdoutTail(new StringDecoder("utf8"));
    child.stdout?.on("data", (chunk: Buffer) => {
      logStream.write(chunk);
      stdoutTail.append(chunk);
    });
    child.stdout?.on("end", () => stdoutTail.end());

    child.stderr?.on("data", (chunk: Buffer) => {
      logStream.write(chunk);
    });

    let settled = false;
    let timedOut = false;
    let termination: Promise<void> | undefined;
    let logFailure: Error | undefined;

    const done = new Promise<AgentRunResult>((resolve) => {
      const timeout = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        logStream.write(
          `\n[cli-timeout] adapter=${this.name} run=${req.runId} exceeded ${req.timeoutMs}ms, sending SIGTERM\n`,
        );
        termination = killChildWithEscalation(
          child,
          this.killGraceMs,
        );
      }, req.timeoutMs);
      timeout.unref();

      const finish = async (result: AgentRunResult) => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        try { await (termination ?? killChildWithEscalation(child, this.killGraceMs)); }
        catch (error) { result = { ...result, exitCode: 1, summary: `CLI termination failed: ${(error as Error).message}` }; }
        await new Promise<void>(complete => {
          if (logStream.destroyed) complete();
          else { const finished = () => complete(); logStream.once("error", finished); logStream.end(finished); }
        });
        resolve(logFailure ? { ...result, exitCode: 1, summary: `Cannot persist CLI log: ${logFailure.message}` } : result);
      };

      logStream.on("error", error => {
        logFailure = error;
        void finish({ exitCode: 1, summary: `Cannot persist CLI log: ${error.message}`, rawLogPath: req.logPath });
      });

      child.on("close", (code, signal) => {
        const exitCode = code ?? (timedOut ? 124 : signal ? 128 : 1);
        const capturedStdout = stdoutTail.text();
        const parsed =
          this.outputFormat === "json" || capturedStdout.includes("{")
            ? parseStructuredCliOutput(capturedStdout)
            : null;

        // If structured output carries a QA verdict and report file does not yet exist, persist it
        const qaReportPath = req.env?.["ISSUEQ_QA_REPORT_PATH"];
        let reportFailure: Error | undefined;
        if (
          req.role === "qa" &&
          parsed?.verdict &&
          qaReportPath &&
          !fs.existsSync(qaReportPath)
        ) {
          try {
            fs.mkdirSync(path.dirname(qaReportPath), { recursive: true });
            fs.writeFileSync(
              qaReportPath,
              JSON.stringify(parsed.qaReport ?? {
                verdict: parsed.verdict,
                summary: parsed.summary ?? `CLI QA verdict=${parsed.verdict}`,
              }, null, 2) + "\n",
              "utf8",
            );
          } catch (error) { reportFailure = error as Error; }
        }

        const defaultSummary = timedOut
          ? `CLI adapter "${this.name}" timed out after ${req.timeoutMs}ms`
          : exitCode === 0
            ? `CLI adapter "${this.name}" completed (exit 0)`
            : `CLI adapter "${this.name}" exited with code=${exitCode}${signal ? ` signal=${signal}` : ""}`;

        finish({
          exitCode: reportFailure ? 1 : exitCode,
          ...(timedOut ? { timedOut: true } : {}),
          summary: reportFailure ? `Cannot persist CLI QA report: ${reportFailure.message}` : parsed?.summary ?? defaultSummary,
          ...(parsed?.outputCommit !== undefined
            ? { outputCommit: parsed.outputCommit }
            : {}),
          ...(parsed?.artifacts ? { artifacts: parsed.artifacts } : {}),
          ...(parsed?.tokenUsage ? { tokenUsage: parsed.tokenUsage } : {}),
          ...(parsed?.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
          rawLogPath: req.logPath,
        });
      });

      child.on("error", (err) => {
        logStream.write(`\n[cli-error] ${err.message}\n`);
        finish({
          exitCode: 1,
          summary: `CLI adapter "${this.name}" spawn failed: ${err.message}`,
          rawLogPath: req.logPath,
        });
      });
    });

    return {
      pid: child.pid,
      activate,
      done,
      cancel: async () => {
        if (settled) { await done; return; }
        logStream.write(
          `\n[cli-cancel] cancelling adapter=${this.name} run=${req.runId}\n`,
        );
        const cancellation = termination ??= killChildWithEscalation(
          child,
          this.killGraceMs,
        );
        await Promise.race([
          done,
          new Promise<void>((resolve) => {
            const cap = setTimeout(resolve, this.killGraceMs + 500);
            cap.unref();
          }),
        ]);
        await cancellation;
      },
    };
  }
}
