import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { IssueQError, type AgentRole } from "@issueq/protocol";

export interface AgentRequest {
  runId: string;
  taskId: string;
  role: AgentRole;
  workspace: string;
  baseCommit: string | null;
  instructions: string;
  timeoutMs: number;
  logPath: string;
  env?: Record<string, string>;
}

export interface AgentRunResult {
  exitCode: number;
  summary: string;
  outputCommit?: string | null;
  rawLogPath: string;
}

export interface AgentRunHandle {
  pid?: number;
  done: Promise<AgentRunResult>;
  cancel(): Promise<void>;
}

export interface AgentAdapter {
  readonly name: string;
  readonly capabilities: readonly AgentRole[];
  start(req: AgentRequest): Promise<AgentRunHandle>;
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
  shouldFail?: boolean;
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
  private readonly shouldFail: boolean;

  constructor(options: MockAdapterOptions = {}) {
    this.delayMs = options.delayMs ?? 50;
    this.shouldFail = options.shouldFail ?? false;
  }

  async start(req: AgentRequest): Promise<AgentRunHandle> {
    fs.mkdirSync(path.dirname(req.logPath), { recursive: true });
    fs.writeFileSync(
      req.logPath,
      `[mock] starting run=${req.runId} task=${req.taskId} role=${req.role} workspace=${req.workspace}\n`,
      "utf8",
    );

    let cancelled = false;
    let timer: NodeJS.Timeout | undefined;
    let resolveDone!: (res: AgentRunResult) => void;

    const done = new Promise<AgentRunResult>((resolve) => {
      resolveDone = resolve;
    });

    timer = setTimeout(() => {
      if (cancelled) return;
      const exitCode = this.shouldFail ? 1 : 0;
      const summary = this.shouldFail
        ? `Mock ${req.role} failed for ${req.taskId}`
        : `Mock ${req.role} completed for ${req.taskId}`;
      fs.appendFileSync(req.logPath, `[mock] ${summary}\n`, "utf8");
      resolveDone({
        exitCode,
        summary,
        outputCommit: req.baseCommit,
        rawLogPath: req.logPath,
      });
    }, this.delayMs);

    return {
      done,
      async cancel() {
        if (cancelled) return;
        cancelled = true;
        if (timer) clearTimeout(timer);
        fs.appendFileSync(req.logPath, `[mock] cancelled run=${req.runId}\n`, "utf8");
        resolveDone({
          exitCode: 130,
          summary: `Mock run ${req.runId} cancelled`,
          rawLogPath: req.logPath,
        });
      },
    };
  }
}

export class ShellAdapter implements AgentAdapter {
  readonly name = "shell";
  readonly capabilities: readonly AgentRole[] = [
    "coding",
    "qa",
    "repair",
    "integrator",
  ];

  async start(req: AgentRequest): Promise<AgentRunHandle> {
    if (!req.instructions.trim()) {
      throw new IssueQError(
        "INVALID_INPUT",
        "ShellAdapter requires a command in instructions",
      );
    }

    fs.mkdirSync(path.dirname(req.logPath), { recursive: true });
    const logStream = fs.createWriteStream(req.logPath, { flags: "a" });

    const child: ChildProcess = spawn("sh", ["-lc", req.instructions], {
      cwd: req.workspace,
      env: { ...process.env, ...req.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);

    let settled = false;
    const done = new Promise<AgentRunResult>((resolve) => {
      const timeout = setTimeout(() => {
        if (!settled) {
          child.kill("SIGTERM");
        }
      }, req.timeoutMs);

      child.on("close", (code, signal) => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        logStream.end();
        const exitCode = code ?? (signal ? 128 : 1);
        resolve({
          exitCode,
          summary:
            exitCode === 0
              ? `Shell command succeeded (exit 0)`
              : `Shell command exited with code=${exitCode}${signal ? ` signal=${signal}` : ""}`,
          rawLogPath: req.logPath,
        });
      });

      child.on("error", (err) => {
        clearTimeout(timeout);
        if (settled) return;
        settled = true;
        logStream.write(`\n[shell-error] ${err.message}\n`);
        logStream.end();
        resolve({
          exitCode: 1,
          summary: `Shell spawn failed: ${err.message}`,
          rawLogPath: req.logPath,
        });
      });
    });

    return {
      pid: child.pid,
      done,
      async cancel() {
        if (settled) return;
        child.kill("SIGTERM");
      },
    };
  }
}
