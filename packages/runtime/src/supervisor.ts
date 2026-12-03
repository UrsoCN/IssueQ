import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { IssueQService } from "@issueq/core";
import { getHeadCommit, isGitRepo, WorktreeManager } from "@issueq/git";
import {
  EventReadInputSchema,
  IssueQError,
  JsonRpcRequestSchema,
  QaSubmitInputSchema,
  RunCancelInputSchema,
  RunSpawnInputSchema,
  RunStatusInputSchema,
  TaskCreateInputSchema,
  TaskGetInputSchema,
  TaskListInputSchema,
  TaskUpdateInputSchema,
  toIssueQError,
  type AgentRunRecord,
  type DaemonStatusOutput,
  type JsonRpcResponse,
} from "@issueq/protocol";
import {
  AdapterRegistry,
  MockAdapter,
  ShellAdapter,
  type AgentRunHandle,
} from "./adapter.js";

export interface SupervisorOptions {
  repoRoot: string;
  adapters?: AdapterRegistry;
}

export class SupervisorDaemon {
  private readonly service: IssueQService;
  private readonly adapters: AdapterRegistry;
  private readonly activeHandles = new Map<string, AgentRunHandle>();
  private server: net.Server | null = null;
  private startedAt: string | null = null;

  constructor(options: SupervisorOptions) {
    this.service = IssueQService.open(options.repoRoot);
    if (options.adapters) {
      this.adapters = options.adapters;
    } else {
      this.adapters = new AdapterRegistry();
      this.adapters.register(new MockAdapter());
      this.adapters.register(new ShellAdapter());
    }
  }

  get socketPath(): string {
    return this.service.paths.socketPath;
  }

  async start(): Promise<void> {
    this.recoverOrphanRuns();

    if (fs.existsSync(this.socketPath)) {
      fs.rmSync(this.socketPath, { force: true });
    }

    this.startedAt = new Date().toISOString();
    fs.writeFileSync(
      this.service.paths.pidPath,
      JSON.stringify(
        { pid: process.pid, startedAt: this.startedAt, socketPath: this.socketPath },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    this.server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (line) {
            void this.handleLine(line).then((resp) => {
              if (!socket.destroyed) {
                socket.write(JSON.stringify(resp) + "\n");
              }
            });
          }
          newlineIdx = buffer.indexOf("\n");
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.socketPath, () => resolve());
    });
  }

  async stop(): Promise<void> {
    for (const handle of this.activeHandles.values()) {
      await handle.cancel();
    }
    this.activeHandles.clear();

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    if (fs.existsSync(this.socketPath)) {
      fs.rmSync(this.socketPath, { force: true });
    }
    if (fs.existsSync(this.service.paths.pidPath)) {
      fs.rmSync(this.service.paths.pidPath, { force: true });
    }
    this.service.close();
  }

  private recoverOrphanRuns(): void {
    const stale = this.service.listActiveRuns();
    for (const run of stale) {
      this.service.transitionRun(run.id, "FAILED", {
        summary: "Marked FAILED during supervisor startup recovery",
      });
    }
  }

  private async handleLine(line: string): Promise<JsonRpcResponse> {
    let id: string | number | null = null;
    try {
      const parsed = JsonRpcRequestSchema.parse(JSON.parse(line));
      id = parsed.id;
      const result = await this.dispatch(parsed.method, parsed.params);
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      const normalized = toIssueQError(err);
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: normalized.code === "INVALID_INPUT" ? -32602 : -32000,
          message: normalized.message,
          data: {
            code: normalized.code,
            message: normalized.message,
            ...(normalized.details ? { details: normalized.details } : {}),
          },
        },
      };
    }
  }

  private async dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "daemon.status": {
        const status: DaemonStatusOutput = {
          running: true,
          pid: process.pid,
          socketPath: this.socketPath,
          startedAt: this.startedAt,
          activeRuns: this.activeHandles.size,
        };
        return status;
      }
      case "daemon.stop": {
        setTimeout(() => {
          void this.stop().then(() => process.exit(0));
        }, 20);
        return { stopping: true };
      }
      case "task.create":
        return this.service.createTask(TaskCreateInputSchema.parse(params));
      case "task.get": {
        const { taskId } = TaskGetInputSchema.parse(params);
        return this.service.getTask(taskId);
      }
      case "task.list":
        return this.service.listTasks(TaskListInputSchema.parse(params ?? {}));
      case "task.update":
        return this.service.updateTask(TaskUpdateInputSchema.parse(params));
      case "run.spawn":
        return this.spawnRun(RunSpawnInputSchema.parse(params));
      case "run.status": {
        const { runId } = RunStatusInputSchema.parse(params);
        return this.service.getRun(runId);
      }
      case "run.cancel": {
        const { runId } = RunCancelInputSchema.parse(params);
        return this.cancelRun(runId);
      }
      case "qa.submit":
        return this.submitQa(QaSubmitInputSchema.parse(params));
      case "event.read":
        return this.service.readEvents(EventReadInputSchema.parse(params ?? {}));
      default:
        throw new IssueQError("INVALID_INPUT", `Unknown RPC method: ${method}`);
    }
  }

  private async spawnRun(
    input: ReturnType<typeof RunSpawnInputSchema.parse>,
  ): Promise<AgentRunRecord> {
    const adapter = this.adapters.get(input.adapter);
    this.service.getTask(input.taskId);

    const repoRoot = this.service.paths.repoRoot;
    const gitRepo = await isGitRepo(repoRoot);
    const baseCommit = gitRepo ? await getHeadCommit(repoRoot) : null;

    const run = this.service.createRunRecord({
      taskId: input.taskId,
      role: input.role,
      adapter: adapter.name,
      baseCommit,
    });

    const logPath = path.join(this.service.paths.logsDir, `${run.id}.log`);
    let workspace = repoRoot;

    if (input.createWorktree && gitRepo && baseCommit) {
      const wtManager = new WorktreeManager(
        repoRoot,
        this.service.paths.worktreesDir,
      );
      const wt = await wtManager.create({
        name: `${input.taskId}-${run.id}`,
        baseRef: baseCommit,
      });
      workspace = wt.path;
    }

    this.service.transitionRun(run.id, "STARTING", {
      worktreePath: workspace,
      logPath,
    });

    const handle = await adapter.start({
      runId: run.id,
      taskId: input.taskId,
      role: input.role,
      workspace,
      baseCommit,
      instructions: input.instructions,
      timeoutMs: input.timeoutMs,
      logPath,
    });

    this.activeHandles.set(run.id, handle);
    const runningRecord = this.service.transitionRun(run.id, "RUNNING", {
      pid: handle.pid ?? null,
    });

    void handle.done
      .then((res) => {
        this.activeHandles.delete(run.id);
        const current = this.service.getRun(run.id);
        if (current.status !== "RUNNING") return;
        this.service.transitionRun(
          run.id,
          res.exitCode === 0 ? "COMPLETED" : "FAILED",
          {
            exitCode: res.exitCode,
            outputCommit: res.outputCommit ?? null,
            summary: res.summary,
          },
        );
      })
      .catch((err) => {
        this.activeHandles.delete(run.id);
        const current = this.service.getRun(run.id);
        if (current.status !== "RUNNING") return;
        this.service.transitionRun(run.id, "FAILED", {
          summary: err instanceof Error ? err.message : String(err),
        });
      });

    return runningRecord;
  }

  private async cancelRun(runId: string): Promise<AgentRunRecord> {
    const handle = this.activeHandles.get(runId);
    if (handle) {
      await handle.cancel();
      this.activeHandles.delete(runId);
    }
    const current = this.service.getRun(runId);
    if (
      current.status === "CREATED" ||
      current.status === "STARTING" ||
      current.status === "RUNNING"
    ) {
      return this.service.transitionRun(runId, "CANCELLED", {
        summary: "Cancelled by user request",
      });
    }
    return current;
  }

  private async submitQa(
    input: ReturnType<typeof QaSubmitInputSchema.parse>,
  ) {
    const task = this.service.getTask(input.taskId);
    const targetCommit =
      input.targetCommit ??
      task.headCommit ??
      (await getHeadCommit(this.service.paths.repoRoot)) ??
      "HEAD";

    const run = await this.spawnRun({
      taskId: input.taskId,
      role: "qa",
      adapter: input.adapter,
      instructions: input.instructions,
      timeoutMs: 300_000,
      createWorktree: false,
    });

    const qaRun = this.service.createQARun({
      taskId: input.taskId,
      agentRunId: run.id,
      targetCommit,
    });

    return { qaRun, agentRun: run };
  }
}
