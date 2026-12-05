import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  IssueQService,
  ResourceScoreboard,
  isTerminalAgentRunStatus,
  isTerminalQARunStatus,
} from "@issueq/core";
import {
  WorktreeManager,
  anchorCommitRef,
  anchorRunCommit,
  captureGitFileHashes,
  captureWorktreeResult,
  composeDependencyCommit,
  getHeadCommit,
  isGitRepo,
} from "@issueq/git";
import {
  ArtifactListInputSchema,
  ArtifactRegisterInputSchema,
  CompletionListInputSchema,
  EventReadInputSchema,
  IssueQError,
  JsonRpcRequestSchema,
  PreparedManifestSchema,
  QAReportSchema,
  QaGetInputSchema,
  QaListInputSchema,
  QaSubmitInputSchema,
  RunCancelInputSchema,
  RunSpawnInputSchema,
  RunStatusInputSchema,
  SnapshotCreateInputSchema,
  SnapshotGetInputSchema,
  SnapshotListInputSchema,
  TaskCreateInputSchema,
  TaskDepAddInputSchema,
  TaskDepCheckInputSchema,
  TaskDepListInputSchema,
  TaskDepRemoveInputSchema,
  TaskGetInputSchema,
  TaskListInputSchema,
  TaskPrepareInputSchema,
  TaskUpdateInputSchema,
  TaskValidateInputSchema,
  toIssueQError,
  type AgentRole,
  type AgentRunRecord,
  type AgentRunStatus,
  type DaemonStatusOutput,
  type IssueQueueItem,
  type JsonRpcResponse,
  type PreparedManifest,
  type QaSubmitOutput,
  type QAReport,
  type QAVerdict,
  type SchedulerTickOutput,
  type SnapshotRecord,
  type TaskRecord,
  type TaskStatus,
  type WorkflowStatusOutput,
} from "@issueq/protocol";
import {
  AdapterRegistry,
  CliAgentAdapter,
  MockAdapter,
  ShellAdapter,
  type AgentRunHandle,
  type AgentRunResult,
} from "./adapter.js";
import {
  acquireSingletonLock,
  isIssueQWorkerProcess,
  isProcessAlive,
  releaseSingletonLock,
  terminateProcessTree,
} from "./process-utils.js";
import { SchedulerLoop } from "./scheduler-loop.js";

export interface SupervisorSchedulerOptions {
  enabled?: boolean;
  tickIntervalMs?: number;
  defaultAdapter?: string;
  requireQaForDependencies?: boolean;
  speculativePrepEnabled?: boolean;
  speculativeBudget?: number;
  createWorktree?: boolean;
  timeoutMs?: number;
}

export interface SupervisorOptions {
  repoRoot: string;
  adapters?: AdapterRegistry;
  leaseMs?: number;
  heartbeatIntervalMs?: number;
  leaseCheckIntervalMs?: number;
  killGraceMs?: number;
  scheduler?: SupervisorSchedulerOptions;
}

interface ActiveRunEntry {
  runId: string;
  taskId: string;
  role: AgentRole;
  handle: AgentRunHandle;
  workspace: string;
  createdWorktree: boolean;
  baseSnapshotId?: string;
  prepManifestPath?: string;
  qaRunId?: string;
  qaReportPath?: string;
  startedAtMs: number;
  timeoutMs: number;
}

export class SupervisorDaemon {
  private readonly service: IssueQService;
  private readonly adapters: AdapterRegistry;
  private readonly scoreboard: ResourceScoreboard;
  private readonly schedulerLoop: SchedulerLoop;
  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly launchPromises = new Map<string, Promise<AgentRunRecord>>();
  private readonly speculativeBudgetOverride: number | undefined;
  private readonly instanceId = crypto.randomBytes(6).toString("hex");
  private readonly leaseMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly leaseCheckIntervalMs: number;
  private readonly killGraceMs: number;
  private readonly schedulerDefaultAdapter: string;
  private readonly schedulerCreateWorktree: boolean;
  private readonly schedulerTimeoutMs: number;
  private readonly requireQaForDependencies: boolean;

  private server: net.Server | null = null;
  private startedAt: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lockAcquired = false;
  private stopping = false;

  constructor(options: SupervisorOptions) {
    this.service = IssueQService.open(options.repoRoot);
    const config = this.service.loadConfig();
    this.speculativeBudgetOverride = options.scheduler?.speculativeBudget;

    this.leaseMs = options.leaseMs ?? config.leaseMs;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? config.heartbeatIntervalMs;
    this.leaseCheckIntervalMs =
      options.leaseCheckIntervalMs ??
      Math.max(200, Math.min(this.heartbeatIntervalMs, 5000));
    this.killGraceMs = options.killGraceMs ?? 1500;

    this.schedulerDefaultAdapter =
      options.scheduler?.defaultAdapter ?? config.defaultAdapter;
    this.schedulerCreateWorktree = options.scheduler?.createWorktree ?? true;
    this.schedulerTimeoutMs = options.scheduler?.timeoutMs ?? 300_000;
    this.requireQaForDependencies =
      options.scheduler?.requireQaForDependencies ??
      config.scheduler.requireQaForDependencies;

    if (options.adapters) {
      this.adapters = options.adapters;
    } else {
      this.adapters = new AdapterRegistry();
      this.adapters.register(new MockAdapter());
      this.adapters.register(new ShellAdapter({ killGraceMs: this.killGraceMs }));
      for (const tpl of config.cliAdapters) {
        this.adapters.register(new CliAgentAdapter(tpl));
      }
    }

    this.scoreboard = new ResourceScoreboard({
      concurrency: config.concurrency,
      maxWorktrees: config.maxWorktrees,
      speculativeBudget:
        options.scheduler?.speculativeBudget ?? config.scheduler.speculativeBudget,
    });

    this.schedulerLoop = new SchedulerLoop({
      service: this.service,
      scoreboard: this.scoreboard,
      enabled: options.scheduler?.enabled ?? config.scheduler.enabled,
      tickIntervalMs:
        options.scheduler?.tickIntervalMs ?? config.scheduler.tickIntervalMs,
      requireQaForDependencies: this.requireQaForDependencies,
      speculativePrepEnabled:
        options.scheduler?.speculativePrepEnabled ??
        config.scheduler.speculativePrepEnabled,
      speculativeBudget:
        options.scheduler?.speculativeBudget ??
        config.scheduler.speculativeBudget,
      needsWorktree: this.schedulerCreateWorktree,
      validateReadyPreparations: () => this.validateReadyPreparations(),
      dispatch: (item, reservationToken, speculative) =>
        this.dispatchScheduledItem(item, reservationToken, speculative),
    });
  }

  get socketPath(): string {
    return this.service.paths.socketPath;
  }

  async start(): Promise<void> {
    this.stopping = false;
    this.startedAt = new Date().toISOString();

    acquireSingletonLock(this.service.paths.lockPath, {
      pid: process.pid,
      instanceId: this.instanceId,
      startedAt: this.startedAt,
      socketPath: this.socketPath,
    });
    this.lockAcquired = true;

    try {
      await this.recoverOrphanRuns();
      await this.ensureInitialSnapshot();

      // Safe to remove stale socket ONLY after acquiring the singleton lock
      if (fs.existsSync(this.socketPath)) {
        fs.rmSync(this.socketPath, { force: true });
      }

      fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });
      fs.writeFileSync(
        this.service.paths.pidPath,
        JSON.stringify(
          {
            pid: process.pid,
            startedAt: this.startedAt,
            socketPath: this.socketPath,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      this.server = net.createServer((socket) => {
        // A client may time out after launch was accepted; its disconnect must not crash the daemon.
        socket.on("error", () => socket.destroy());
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

      this.startBackgroundLoops();
      if (this.schedulerLoop.getState().enabled) {
        this.schedulerLoop.start();
      }
    } catch (err) {
      if (fs.existsSync(this.service.paths.pidPath)) {
        fs.rmSync(this.service.paths.pidPath, { force: true });
      }
      if (this.lockAcquired) {
        releaseSingletonLock(this.service.paths.lockPath, this.instanceId);
        this.lockAcquired = false;
      }
      throw err;
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    this.schedulerLoop.stop();

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }

    const entries = [...this.activeRuns.values()];
    this.activeRuns.clear();
    this.scoreboard.clear();
    await Promise.allSettled(entries.map((entry) => entry.handle.cancel()));

    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
    if (this.lockAcquired) {
      if (fs.existsSync(this.socketPath)) {
        fs.rmSync(this.socketPath, { force: true });
      }
      if (fs.existsSync(this.service.paths.pidPath)) {
        fs.rmSync(this.service.paths.pidPath, { force: true });
      }
      releaseSingletonLock(this.service.paths.lockPath, this.instanceId);
      this.lockAcquired = false;
    }
    this.service.close();
  }

  private startBackgroundLoops(): void {
    this.heartbeatTimer = setInterval(() => {
      if (this.stopping) return;
      for (const entry of this.activeRuns.values()) {
        if (entry.handle.pid && !isProcessAlive(entry.handle.pid)) {
          continue;
        }
        try {
          this.service.heartbeatRun(entry.runId, this.leaseMs);
        } catch {
          // Ignore transient DB or already-finished run errors
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    this.watchdogTimer = setInterval(() => {
      if (this.stopping) return;
      void this.checkExpiredLeases();
    }, this.leaseCheckIntervalMs);
    this.watchdogTimer.unref();
  }

  private async checkExpiredLeases(): Promise<void> {
    if (this.stopping) return;

    const expired = this.service.listExpiredLeaseRuns();
    for (const run of expired) {
      if (this.stopping) return;
      const entry = this.activeRuns.get(run.id);
      if (entry) {
        this.activeRuns.delete(run.id);
      }
      this.scoreboard.release(run.id);

      if (run.pid && isIssueQWorkerProcess(run.pid, run.id, run.worktreePath)) {
        await terminateProcessTree(run.pid, { graceMs: this.killGraceMs });
      }
      if (entry) {
        await entry.handle.cancel().catch(() => {});
      }

      if (this.stopping) return;
      const latest = this.service.getRun(run.id);
      if (isTerminalAgentRunStatus(latest.status)) continue;

      this.service.transitionRun(run.id, "TIMEOUT", {
        summary: "Worker lease expired without heartbeat",
      });

      this.handleTaskAfterFailedRun(latest.taskId, latest.role, run.id, "lease_expired");

      const qaRun =
        (entry?.qaRunId ? this.service.getQARun(entry.qaRunId) : null) ??
        this.service.getQARunByAgentRunId(run.id);
      if (qaRun && !isTerminalQARunStatus(qaRun.status)) {
        this.service.transitionQARun(qaRun.id, "INCONCLUSIVE", {
          summary: "QA worker lease expired",
        });
      }

      if (entry?.baseSnapshotId) {
        this.releaseSnapshotBestEffort(entry.baseSnapshotId);
      }
      if ((entry?.role === "qa" || entry?.role === "prep") && entry.createdWorktree) {
        await this.cleanupWorktreeBestEffort(entry.workspace);
      }
      this.schedulerLoop.notify();
    }
  }

  private async ensureInitialSnapshot(): Promise<SnapshotRecord | null> {
    const existing = this.service.getLatestSnapshot();
    if (existing) return existing;
    const repoRoot = this.service.paths.repoRoot;
    if (!(await isGitRepo(repoRoot))) return null;
    const head = await getHeadCommit(repoRoot);
    if (!head) return null;
    const files = await captureGitFileHashes(repoRoot, head).catch(() => ({}));
    return this.service.createSnapshot({
      gitCommit: head,
      files,
      metadata: { source: "daemon_startup" },
    });
  }

  private dependencyInput(taskId: string, rootCommit: string) {
    const edges = this.service.listTaskDependencies({ depStage: "action" });
    const visited = new Set<string>();
    const dependencies: Array<{ taskId: string; commit: string }> = [];
    const visit = (id: string): void => {
      if (visited.has(id)) return;
      visited.add(id);
      for (const edge of edges.filter((edge) => edge.taskId === id)
        .sort((a, b) => a.dependsOnTaskId.localeCompare(b.dependsOnTaskId))) visit(edge.dependsOnTaskId);
      if (id !== taskId) {
        const commit = this.service.getTask(id).headCommit;
        if (commit) dependencies.push({ taskId: id, commit });
      }
    };
    visit(taskId);
    const inputKey = crypto.createHash("sha256").update(JSON.stringify({ rootCommit, dependencies })).digest("hex");
    return { rootCommit, dependencies, inputKey };
  }

  private async resolveTaskInputSnapshot(taskId: string): Promise<SnapshotRecord | null> {
    const repoRoot = this.service.paths.repoRoot;
    if (!(await isGitRepo(repoRoot))) return this.service.getLatestSnapshot();
    const rootCommit = await getHeadCommit(repoRoot);
    if (!rootCommit) throw new IssueQError("GIT_ERROR", "Dependency input requires a committed Git HEAD", { taskId });
    const input = this.dependencyInput(taskId, rootCommit);
    const existing = this.service.snapshots.findInputSnapshot(taskId, input.inputKey);
    if (existing) return existing;
    const commit = await composeDependencyCommit(repoRoot, rootCommit, input.dependencies.map((dep) => dep.commit));
    const files = await captureGitFileHashes(repoRoot, commit);
    if (await getHeadCommit(repoRoot) !== rootCommit || this.dependencyInput(taskId, rootCommit).inputKey !== input.inputKey) {
      throw new IssueQError("DEPENDENCY_UNSATISFIED", "Dependency versions changed while building input; retry", { taskId });
    }
    const snapshot = this.service.createSnapshot({
      kind: "dependency_input", gitCommit: commit, files,
      metadata: { taskId, ...input },
    });
    await anchorCommitRef(repoRoot, `refs/issueq/inputs/${snapshot.id}`, commit);
    return snapshot;
  }

  private async validateTaskInput(taskId: string, targetSnapshotId?: string) {
    const snapshot = targetSnapshotId ? this.service.getSnapshot(targetSnapshotId) : await this.resolveTaskInputSnapshot(taskId);
    return this.service.validateTaskPreparation(taskId, snapshot?.id);
  }

  private async publishSnapshotForCommit(
    cwd: string,
    commitSha: string,
    metadata?: Record<string, unknown>,
  ): Promise<SnapshotRecord | null> {
    try {
      const files = await captureGitFileHashes(cwd, commitSha);
      return this.service.createSnapshot({
        kind: "task_result",
        gitCommit: commitSha,
        files,
        metadata,
      });
    } catch {
      return null;
    }
  }

  private releaseSnapshotBestEffort(snapshotId?: string): void {
    if (!snapshotId) return;
    try {
      this.service.releaseSnapshot(snapshotId);
    } catch {
      // Ignore if snapshot no longer exists or already released
    }
  }

  private readStructuredPrepManifest(manifestPath?: string): PreparedManifest {
    if (manifestPath && fs.existsSync(manifestPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
        return PreparedManifestSchema.parse(raw);
      } catch {
        // Fall through to empty manifest
      }
    }
    return PreparedManifestSchema.parse({});
  }

  private async validateReadyPreparations(): Promise<number> {
    const activeTaskIds = new Set<string>(
      this.service.listActiveRuns().map((r) => r.taskId),
    );
    const waiting = [
      ...this.service.listTasks({ status: "WAITING_DEPENDENCY", limit: 500 }),
      ...this.service.listTasks({ status: "PREPARED", limit: 500 }),
    ];

    let validated = 0;
    for (const task of waiting) {
      if (activeTaskIds.has(task.id)) continue;
      const depCheck = this.service.checkTaskDependencies(task.id, "action", {
        requireQaForDependencies: this.requireQaForDependencies,
      });
      if (!depCheck.satisfied) continue;
      try {
        await this.validateTaskInput(task.id);
        validated += 1;
      } catch {
        // Skip tasks without a preparation manifest or transitioned concurrently
      }
    }
    return validated;
  }

  private async recoverOrphanRuns(): Promise<void> {
    const staleRuns = this.service.listActiveRuns();
    for (const run of staleRuns) {
      if (run.pid && isIssueQWorkerProcess(run.pid, run.id, run.worktreePath)) {
        await terminateProcessTree(run.pid, { graceMs: this.killGraceMs });
      }

      this.service.transitionRun(run.id, "FAILED", {
        summary: "Marked FAILED during supervisor startup recovery (supervisor_crash_recovery)",
      });

      if (run.baseSnapshotId) {
        this.releaseSnapshotBestEffort(run.baseSnapshotId);
      }

      this.handleTaskAfterFailedRun(
        run.taskId,
        run.role,
        run.id,
        "supervisor_crash_recovery",
      );
    }

    const staleQARuns = this.service.listActiveQARuns();
    for (const qaRun of staleQARuns) {
      this.service.transitionQARun(qaRun.id, "INCONCLUSIVE", {
        summary:
          "Marked INCONCLUSIVE during supervisor startup recovery (supervisor_crash_recovery)",
      });
    }
  }

  private handleTaskAfterFailedRun(
    taskId: string,
    role: AgentRole,
    runId: string,
    reason: string,
  ): void {
    try {
      const task = this.service.getTask(taskId);
      const maxRetries = this.service.loadConfig().maxRetries;

      if (role === "coding" && task.status === "EXECUTING") {
        if (task.retryCount + 1 > maxRetries) {
          this.service.transitionTask(task.id, "BLOCKED", {
            incrementRetry: true,
            reason: `${reason}:max_retries_exceeded`,
            extraPayload: { runId },
          });
        } else {
          this.service.transitionTask(task.id, "ACTION_READY", {
            incrementRetry: true,
            reason,
            extraPayload: { runId },
          });
        }
      } else if (role === "repair" && task.status === "REPAIRING") {
        if (task.retryCount + 1 > maxRetries) {
          this.service.transitionTask(task.id, "BLOCKED", {
            incrementRetry: true,
            reason: `${reason}:max_retries_exceeded`,
            extraPayload: { runId },
          });
        } else {
          this.service.transitionTask(task.id, "QA_FAILED", {
            incrementRetry: true,
            reason,
            extraPayload: { runId },
          });
        }
      } else if (
        role === "prep" &&
        (task.status === "PREPARING" || task.status === "REPREPARING")
      ) {
        this.service.transitionTask(task.id, "BLOCKED", {
          incrementRetry: true,
          reason,
          extraPayload: { runId },
        });
      }
    } catch {
      // Ignore if task was deleted or already transitioned manually
    }
  }

  private async cleanupWorktreeBestEffort(worktreePath: string): Promise<void> {
    try {
      const wtManager = new WorktreeManager(
        this.service.paths.repoRoot,
        this.service.paths.worktreesDir,
      );
      await wtManager.remove(worktreePath, { force: true });
    } catch {
      // Best-effort cleanup
    }
  }

  private buildWorkerEnv(params: {
    runId: string;
    taskId: string;
    role: AgentRole;
    workspace: string;
    baseCommit: string | null;
    extra?: Record<string, string>;
  }): Record<string, string> {
    return {
      ISSUEQ_REPO_ROOT: this.service.paths.repoRoot,
      ISSUEQ_STATE_DIR: this.service.paths.stateDir,
      ISSUEQ_ARTIFACTS_DIR: this.service.paths.artifactsDir,
      ISSUEQ_TASK_ID: params.taskId,
      ISSUEQ_RUN_ID: params.runId,
      ISSUEQ_ROLE: params.role,
      ISSUEQ_WORKSPACE: params.workspace,
      ...(params.baseCommit ? { ISSUEQ_BASE_COMMIT: params.baseCommit } : {}),
      ...(params.extra ?? {}),
    };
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
          activeRuns: this.activeRuns.size,
        };
        return status;
      }
      case "daemon.stop": {
        setTimeout(() => {
          void this.stop().then(() => process.exit(0));
        }, 20);
        return { stopping: true };
      }
      case "task.create": {
        const created = this.service.createTask(TaskCreateInputSchema.parse(params));
        this.schedulerLoop.notify();
        return created;
      }
      case "task.get": {
        const { taskId } = TaskGetInputSchema.parse(params);
        return this.service.getTask(taskId);
      }
      case "task.list":
        return this.service.listTasks(TaskListInputSchema.parse(params ?? {}));
      case "task.update": {
        const updated = this.service.updateTask(TaskUpdateInputSchema.parse(params));
        this.schedulerLoop.notify();
        return updated;
      }
      case "task.dep.add": {
        const dep = this.service.addTaskDependency(
          TaskDepAddInputSchema.parse(params),
        );
        this.schedulerLoop.notify();
        return dep;
      }
      case "task.dep.remove": {
        const removed = this.service.removeTaskDependency(
          TaskDepRemoveInputSchema.parse(params),
        );
        this.schedulerLoop.notify();
        return removed;
      }
      case "task.dep.list":
        return this.service.listTaskDependencies(
          TaskDepListInputSchema.parse(params ?? {}),
        );
      case "task.dep.check": {
        const parsed = TaskDepCheckInputSchema.parse(params);
        return this.service.checkTaskDependencies(
          parsed.taskId,
          parsed.depStage,
          { requireQaForDependencies: this.requireQaForDependencies },
        );
      }
      case "task.prepare":
        return this.prepareTask(TaskPrepareInputSchema.parse(params));
      case "task.validate": {
        const parsed = TaskValidateInputSchema.parse(params);
        const result = await this.validateTaskInput(
          parsed.taskId,
          parsed.targetSnapshotId,
        );
        this.schedulerLoop.notify();
        return result;
      }
      case "scheduler.start":
        return this.schedulerLoop.start();
      case "scheduler.pause":
        return this.schedulerLoop.pause();
      case "scheduler.status":
        return this.schedulerLoop.getState();
      case "scheduler.tick": {
        const dispatched = await this.schedulerLoop.tick({ force: true });
        const result: SchedulerTickOutput = {
          state: this.schedulerLoop.getState(),
          dispatched,
        };
        return result;
      }
      case "completion.list":
        return this.service.listCompletionBuffer(
          CompletionListInputSchema.parse(params ?? {}),
        );
      case "snapshot.create": {
        const parsed = SnapshotCreateInputSchema.parse(params);
        let files = parsed.files;
        if (
          Object.keys(files).length === 0 &&
          (await isGitRepo(this.service.paths.repoRoot))
        ) {
          try {
            files = await captureGitFileHashes(
              this.service.paths.repoRoot,
              parsed.gitCommit,
            );
          } catch {
            // Keep caller-supplied files map if commit is synthetic
          }
        }
        return this.service.createSnapshot({
          ...parsed,
          files,
        });
      }
      case "snapshot.get": {
        const { snapshotId } = SnapshotGetInputSchema.parse(params);
        return this.service.getSnapshot(snapshotId);
      }
      case "snapshot.list": {
        const { limit } = SnapshotListInputSchema.parse(params ?? {});
        return this.service.listSnapshots(limit);
      }
      case "artifact.register":
        return this.service.registerArtifact(
          ArtifactRegisterInputSchema.parse(params),
        );
      case "artifact.list":
        return this.service.listArtifacts(
          ArtifactListInputSchema.parse(params ?? {}),
        );
      case "workflow.status": {
        const daemon: DaemonStatusOutput = {
          running: true,
          pid: process.pid,
          socketPath: this.socketPath,
          startedAt: this.startedAt,
          activeRuns: this.activeRuns.size,
        };
        const status: WorkflowStatusOutput = {
          daemon,
          scheduler: this.schedulerLoop.getState(),
          scoreboard: this.scoreboard.getSnapshot(),
          queue: this.schedulerLoop.getQueueSnapshot(),
          activeRuns: this.service.listActiveRuns(),
          completionBuffer: this.service.listCompletionBuffer({ limit: 50 }),
          taskCounts: this.service.getTaskStatusCounts(),
        };
        return status;
      }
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
      case "qa.get": {
        const { qaRunId } = QaGetInputSchema.parse(params);
        return this.service.getQARun(qaRunId);
      }
      case "qa.list":
        return this.service.listQARuns(QaListInputSchema.parse(params ?? {}));
      case "event.read":
        return this.service.readEvents(EventReadInputSchema.parse(params ?? {}));
      default:
        throw new IssueQError("INVALID_INPUT", `Unknown RPC method: ${method}`);
    }
  }

  private buildScheduledInstructions(task: TaskRecord): string {
    const lines = [`Task ${task.id}: ${task.title}`];
    if (task.description) {
      lines.push("", task.description);
    }
    if (task.acceptanceCriteria.length > 0) {
      lines.push("", "Acceptance Criteria:");
      for (const criterion of task.acceptanceCriteria) {
        lines.push(`- ${criterion}`);
      }
    }
    return lines.join("\n");
  }

  private async dispatchScheduledItem(
    item: IssueQueueItem,
    reservationToken: string,
    speculative: boolean,
  ): Promise<AgentRunRecord> {
    const task = this.service.getTask(item.taskId);
    const config = this.service.loadConfig();
    const adapterName = this.schedulerDefaultAdapter || config.defaultAdapter;

    if (item.role === "prep") {
      return this.prepareTask(
        TaskPrepareInputSchema.parse({
          taskId: item.taskId,
          adapter: adapterName,
          instructions: this.buildScheduledInstructions(task),
          timeoutMs: this.schedulerTimeoutMs,
          createWorktree: this.schedulerCreateWorktree,
        }),
        { reservationToken, speculative },
      );
    }

    return this.spawnRun(
      RunSpawnInputSchema.parse({
        taskId: item.taskId,
        role: item.role,
        adapter: adapterName,
        instructions: this.buildScheduledInstructions(task),
        timeoutMs: this.schedulerTimeoutMs,
        createWorktree: this.schedulerCreateWorktree,
      }),
      { reservationToken },
    );
  }

  private async admitRun(
    request: { taskId: string; role: AgentRole; adapter: string; createWorktree: boolean; idempotencyKey?: string; targetCommit?: string },
    input: Record<string, unknown>,
    start: (runId: string) => Promise<AgentRunRecord>,
    options: { reservationToken?: string; speculative?: boolean } = {},
  ): Promise<AgentRunRecord> {
    if (this.stopping) throw new IssueQError("DAEMON_UNAVAILABLE", "Supervisor is stopping");
    const requestHash = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
    if (request.idempotencyKey) {
      const existing = this.service.getRunByRequestKey(request.idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash) throw new IssueQError("INVALID_INPUT", "Idempotency key was already used with different input");
        if (options.reservationToken) this.scoreboard.release(options.reservationToken);
        return this.launchPromises.get(existing.run.id) ?? existing.run;
      }
    }
    const adapter = this.adapters.get(request.adapter);
    if (!adapter.capabilities.includes(request.role)) throw new IssueQError("ADAPTER_ERROR", `Adapter ${adapter.name} does not support ${request.role}`);
    const config = this.service.loadConfig();
    this.scoreboard.updateLimits({ concurrency: config.concurrency, maxWorktrees: config.maxWorktrees,
      speculativeBudget: this.speculativeBudgetOverride ?? config.scheduler.speculativeBudget });
    const task = this.service.getTask(request.taskId);
    const speculative = options.speculative ?? (request.role === "prep" && task.status !== "REPREPARING" &&
      !this.service.checkTaskDependencies(task.id, "action", { requireQaForDependencies: this.requireQaForDependencies }).satisfied);
    const token = options.reservationToken ?? `launch:${crypto.randomUUID()}`;
    if (!this.scoreboard.has(token) && !this.scoreboard.acquire(token, request.role, request.createWorktree, { speculative })) {
      const reason = this.scoreboard.canSchedule(request.role, request.createWorktree, { speculative }).reason;
      throw new IssueQError("RESOURCE_LIMIT", `Cannot start worker: ${reason}`, { taskId: task.id, role: request.role, reason });
    }
    let run: AgentRunRecord;
    try {
      run = this.service.createRunRecord({ taskId: task.id, role: request.role, adapter: adapter.name,
        baseCommit: request.role === "qa" ? request.targetCommit ?? task.headCommit : null,
        requestKey: request.idempotencyKey, requestHash,
        allowedTaskStatuses: request.role === "coding" ? ["READY", "ACTION_READY"] :
          request.role === "prep" ? ["BACKLOG", "READY", "REPREPARING"] : request.role === "repair" ? ["QA_FAILED"] : undefined,
      });
      this.scoreboard.rekey(token, run.id);
    } catch (error) {
      this.scoreboard.release(token);
      throw error;
    }
    const promise = start(run.id).catch((error: unknown) => {
      const current = this.service.getRun(run.id);
      if (!isTerminalAgentRunStatus(current.status)) this.service.transitionRun(run.id, "FAILED", {
        summary: error instanceof Error ? error.message : String(error),
      });
      this.scoreboard.release(run.id);
      throw error;
    }).finally(() => {
      this.launchPromises.delete(run.id);
      if (isTerminalAgentRunStatus(this.service.getRun(run.id).status)) this.scoreboard.release(run.id);
    });
    this.launchPromises.set(run.id, promise);
    return promise;
  }

  private prepareTask(input: ReturnType<typeof TaskPrepareInputSchema.parse>, options: { reservationToken?: string; speculative?: boolean } = {}): Promise<AgentRunRecord> {
    return this.admitRun({ ...input, role: "prep" }, input,
      (runId) => this.startPreparationRun(input, { ...options, runId, reservationToken: runId }), options);
  }

  private assertStartupState(runId: string, allowedStatuses?: readonly TaskStatus[]): void {
    const run = this.service.getRun(runId);
    const task = this.service.getTask(run.taskId);
    if (this.stopping || isTerminalAgentRunStatus(run.status) || (allowedStatuses && !allowedStatuses.includes(task.status))) {
      throw new IssueQError("INVALID_STATE_TRANSITION", "Worker claim was cancelled or task changed before startup", { runId, taskId: task.id, status: task.status });
    }
  }

  private spawnRun(input: ReturnType<typeof RunSpawnInputSchema.parse>, options: { reservationToken?: string } = {}): Promise<AgentRunRecord> {
    if (input.role === "prep") return this.prepareTask(TaskPrepareInputSchema.parse(input), options);
    if (input.role === "qa") return this.submitQa(QaSubmitInputSchema.parse(input), options).then((result) => result.agentRun);
    return this.admitRun(input, input,
      (runId) => this.startActionRun(input, { runId, reservationToken: runId }), options);
  }

  private async submitQa(input: ReturnType<typeof QaSubmitInputSchema.parse>, options: { reservationToken?: string } = {}): Promise<QaSubmitOutput> {
    const agentRun = await this.admitRun({ ...input, role: "qa", createWorktree: true }, input,
      (runId) => this.startQaRun(input, runId).then((result) => result.agentRun), options);
    const qaRun = this.service.getQARunByAgentRunId(agentRun.id);
    if (!qaRun) throw new IssueQError("INTERNAL_ERROR", "QA attempt is missing for admitted worker", { runId: agentRun.id });
    return { agentRun, qaRun };
  }

  private async startPreparationRun(
    input: ReturnType<typeof TaskPrepareInputSchema.parse>,
    options: { runId: string; reservationToken?: string; speculative?: boolean },
  ): Promise<AgentRunRecord> {
    const adapter = this.adapters.get(input.adapter);
    const task = this.service.getTask(input.taskId);

    if (
      task.status !== "BACKLOG" &&
      task.status !== "READY" &&
      task.status !== "REPREPARING"
    ) {
      throw new IssueQError(
        "INVALID_STATE_TRANSITION",
        `Cannot prepare task ${task.id} in state ${task.status} (expected BACKLOG, READY, or REPREPARING)`,
        { taskId: task.id, status: task.status },
      );
    }

    const prepDepCheck = this.service.checkTaskDependencies(task.id, "prep");
    if (!prepDepCheck.satisfied) {
      throw new IssueQError(
        "DEPENDENCY_UNSATISFIED",
        `Cannot prepare task ${task.id}: waiting on prep dependencies ${prepDepCheck.blockingTaskIds.join(", ")}`,
        {
          taskId: task.id,
          blockingTaskIds: prepDepCheck.blockingTaskIds,
        },
      );
    }

    const repoRoot = this.service.paths.repoRoot;
    const gitRepo = await isGitRepo(repoRoot);

    let baseSnapshot: SnapshotRecord;
    if (input.snapshotId) {
      baseSnapshot = this.service.getSnapshot(input.snapshotId);
    } else {
      const latest = await this.resolveTaskInputSnapshot(task.id);
      if (latest) {
        baseSnapshot = latest;
      } else {
        const head = (gitRepo ? await getHeadCommit(repoRoot) : null) ?? "HEAD";
        baseSnapshot = this.service.createSnapshot({
          gitCommit: head,
          files: {},
          metadata: { source: "prepare_fallback" },
        });
      }
    }

    // RCU reader pin: protects baseSnapshot while prep worker reads it
    let snapshotPinned = false;
    const run = this.service.bindRunInput(options.runId, baseSnapshot.gitCommit, baseSnapshot.id);

    const logPath = path.join(this.service.paths.logsDir, `${run.id}.log`);
    const prepManifestPath = path.join(
      this.service.paths.artifactsDir,
      `${run.id}.prep.json`,
    );
    let workspace = repoRoot;
    let createdWorktree = false;
    let handle: AgentRunHandle | undefined;

    try {
      this.service.acquireSnapshot(baseSnapshot.id);
      snapshotPinned = true;
      if (input.createWorktree && gitRepo && baseSnapshot.gitCommit) {
        try {
          const wtManager = new WorktreeManager(
            repoRoot,
            this.service.paths.worktreesDir,
          );
          const wt = await wtManager.create({
            name: `prep-${input.taskId}-${run.id}`,
            baseRef: baseSnapshot.gitCommit,
          });
          workspace = wt.path;
          createdWorktree = true;
        } catch {
          // If baseSnapshot.gitCommit is synthetic (non-existent in Git), fall back to repoRoot
          workspace = repoRoot;
          createdWorktree = false;
        }
      }

      this.service.transitionRun(run.id, "STARTING", {
        worktreePath: workspace,
        logPath,
      });

      const env = this.buildWorkerEnv({
        runId: run.id,
        taskId: input.taskId,
        role: "prep",
        workspace,
        baseCommit: baseSnapshot.gitCommit,
        extra: {
          ISSUEQ_BASE_SNAPSHOT_ID: baseSnapshot.id,
          ISSUEQ_PREP_MANIFEST_PATH: prepManifestPath,
        },
      });

      this.assertStartupState(run.id, ["BACKLOG", "READY", "REPREPARING"]);
      handle = await adapter.start({
        runId: run.id,
        taskId: input.taskId,
        role: "prep",
        workspace,
        baseCommit: baseSnapshot.gitCommit,
        snapshotId: baseSnapshot.id,
        instructions: input.instructions,
        timeoutMs: input.timeoutMs,
        logPath,
        env,
      });

      const leaseExpiresAt = new Date(Date.now() + this.leaseMs).toISOString();
      const runningRecord = this.service.transitionRun(run.id, "RUNNING", {
        pid: handle.pid ?? null,
        leaseExpiresAt,
      });

      if (task.status === "BACKLOG" || task.status === "READY") {
        this.service.transitionTask(task.id, "PREPARING", {
          reason: options.speculative
            ? "speculative_prep_scheduled"
            : "prep_scheduled",
          extraPayload: { runId: run.id, baseSnapshotId: baseSnapshot.id },
        });
      }

      const entry: ActiveRunEntry = {
        runId: run.id,
        taskId: input.taskId,
        role: "prep",
        handle,
        workspace,
        createdWorktree,
        baseSnapshotId: baseSnapshot.id,
        prepManifestPath,
        startedAtMs: Date.now(),
        timeoutMs: input.timeoutMs,
      };
      this.activeRuns.set(run.id, entry);
      if (options.reservationToken) {
        this.scoreboard.rekey(options.reservationToken, run.id, createdWorktree);
      }

      snapshotPinned = false; // ownership transferred to entry completion/cleanup lifecycle
      this.attachCompletionHandler(entry);
      return runningRecord;
    } catch (err) {
      await handle?.cancel().catch(async () => { if (handle?.pid) await terminateProcessTree(handle.pid, { graceMs: this.killGraceMs }); });
      if (options.reservationToken) {
        this.scoreboard.release(options.reservationToken);
      }
      if (snapshotPinned) {
        this.releaseSnapshotBestEffort(baseSnapshot.id);
      }
      const currentRun = this.service.getRun(run.id);
      if (!isTerminalAgentRunStatus(currentRun.status)) {
        this.service.transitionRun(run.id, "FAILED", {
          summary: err instanceof Error ? err.message : String(err),
        });
      }
      if (createdWorktree) {
        await this.cleanupWorktreeBestEffort(workspace);
      }
      throw err;
    }
  }

  private async startActionRun(
    input: ReturnType<typeof RunSpawnInputSchema.parse>,
    options: { runId: string; reservationToken?: string },
  ): Promise<AgentRunRecord> {
    const adapter = this.adapters.get(input.adapter);
    const task = this.service.getTask(input.taskId);

    if (
      input.role === "coding" &&
      task.status !== "READY" &&
      task.status !== "ACTION_READY"
    ) {
      throw new IssueQError(
        "INVALID_STATE_TRANSITION",
        `Cannot spawn coding run for task ${task.id} in state ${task.status} (expected READY or ACTION_READY)`,
        { taskId: task.id, status: task.status },
      );
    }

    if (input.role === "coding") {
      const depCheck = this.service.checkTaskDependencies(task.id, "action", {
        requireQaForDependencies: this.requireQaForDependencies,
      });
      if (!depCheck.satisfied) {
        throw new IssueQError(
          "DEPENDENCY_UNSATISFIED",
          `Cannot spawn coding run for task ${task.id}: waiting on dependencies ${depCheck.blockingTaskIds.join(", ")}`,
          {
            taskId: task.id,
            blockingTaskIds: depCheck.blockingTaskIds,
          },
        );
      }
    }

    if (input.role === "repair" && task.status !== "QA_FAILED") {
      throw new IssueQError(
        "INVALID_STATE_TRANSITION",
        `Cannot spawn repair run for task ${task.id} in state ${task.status} (expected QA_FAILED)`,
        { taskId: task.id, status: task.status },
      );
    }

    const repoRoot = this.service.paths.repoRoot;
    const gitRepo = await isGitRepo(repoRoot);
    const inputSnapshot = input.role === "coding" ? await this.resolveTaskInputSnapshot(task.id) : null;
    if (input.role === "coding" && this.service.getTaskPreparation(task.id)) {
      const decision = await this.validateTaskInput(task.id, inputSnapshot?.id);
      if (!decision.valid) throw new IssueQError("INVALID_STATE_TRANSITION", "Preparation became stale; reprepare before Action", { taskId: task.id });
    }
    const baseCommit =
      input.role === "repair" && task.headCommit
        ? task.headCommit
        : inputSnapshot
          ? inputSnapshot.gitCommit
        : gitRepo
          ? await getHeadCommit(repoRoot)
          : null;

    if (gitRepo && inputSnapshot && !input.createWorktree &&
      (baseCommit !== await getHeadCommit(repoRoot) || (await captureWorktreeResult(repoRoot, baseCommit)).isDirty)) {
      throw new IssueQError("INVALID_INPUT", "Action input requires an isolated worktree; enable createWorktree", { taskId: task.id, snapshotId: inputSnapshot.id });
    }

    const run = this.service.bindRunInput(options.runId, baseCommit, inputSnapshot?.id);

    const logPath = path.join(this.service.paths.logsDir, `${run.id}.log`);
    let workspace = repoRoot;
    let createdWorktree = false;
    let handle: AgentRunHandle | undefined;

    try {
      if (inputSnapshot) this.service.acquireSnapshot(inputSnapshot.id);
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
        createdWorktree = true;
      }

      this.service.transitionRun(run.id, "STARTING", {
        worktreePath: workspace,
        logPath,
      });

      const env = this.buildWorkerEnv({
        runId: run.id,
        taskId: input.taskId,
        role: input.role,
        workspace,
        baseCommit,
      });

      if (inputSnapshot?.kind === "dependency_input") {
        const rootCommit = inputSnapshot.manifest.metadata?.["rootCommit"] as string;
        if (await getHeadCommit(repoRoot) !== rootCommit || this.dependencyInput(task.id, rootCommit).inputKey !== inputSnapshot.manifest.metadata?.["inputKey"] ||
          !this.service.checkTaskDependencies(task.id, "action", { requireQaForDependencies: this.requireQaForDependencies }).satisfied) {
          throw new IssueQError("DEPENDENCY_UNSATISFIED", "Dependency versions changed before Action startup; retry", { taskId: task.id });
        }
      }
      this.assertStartupState(run.id, input.role === "coding" ? ["READY", "ACTION_READY"] : input.role === "repair" ? ["QA_FAILED"] : undefined);
      handle = await adapter.start({
        runId: run.id,
        taskId: input.taskId,
        role: input.role,
        workspace,
        baseCommit,
        snapshotId: inputSnapshot?.id,
        instructions: input.instructions,
        timeoutMs: input.timeoutMs,
        logPath,
        env,
      });

      const leaseExpiresAt = new Date(Date.now() + this.leaseMs).toISOString();
      const runningRecord = this.service.transitionRun(run.id, "RUNNING", {
        pid: handle.pid ?? null,
        leaseExpiresAt,
      });

      // Drive Task state on successful worker startup
      if (input.role === "coding") {
        if (task.status === "READY") {
          this.service.transitionTask(task.id, "ACTION_READY", {
            reason: "coding_run_started",
            extraPayload: { runId: run.id },
          });
        }
        this.service.transitionTask(task.id, "EXECUTING", {
          assignedWorktree: workspace,
          reason: "coding_run_started",
          extraPayload: { runId: run.id },
        });
      } else if (input.role === "repair") {
        this.service.transitionTask(task.id, "REPAIRING", {
          assignedWorktree: workspace,
          reason: "repair_run_started",
          extraPayload: { runId: run.id },
        });
      }

      const entry: ActiveRunEntry = {
        runId: run.id,
        taskId: input.taskId,
        role: input.role,
        handle,
        workspace,
        createdWorktree,
        baseSnapshotId: inputSnapshot?.id,
        startedAtMs: Date.now(),
        timeoutMs: input.timeoutMs,
      };
      this.activeRuns.set(run.id, entry);
      if (options.reservationToken) {
        this.scoreboard.rekey(options.reservationToken, run.id, createdWorktree);
      }

      this.attachCompletionHandler(entry);

      return runningRecord;
    } catch (err) {
      await handle?.cancel().catch(async () => { if (handle?.pid) await terminateProcessTree(handle.pid, { graceMs: this.killGraceMs }); });
      if (inputSnapshot) this.releaseSnapshotBestEffort(inputSnapshot.id);
      if (options.reservationToken) {
        this.scoreboard.release(options.reservationToken);
      }
      const currentRun = this.service.getRun(run.id);
      if (!isTerminalAgentRunStatus(currentRun.status)) {
        this.service.transitionRun(run.id, "FAILED", {
          summary: err instanceof Error ? err.message : String(err),
        });
      }
      if (createdWorktree) {
        await this.cleanupWorktreeBestEffort(workspace);
      }
      throw err;
    }
  }

  private attachCompletionHandler(entry: ActiveRunEntry): void {
    void entry.handle.done
      .then(async (res) => {
        await this.handleRunCompletion(entry, res);
      })
      .catch(async (err) => {
        await this.handleRunError(entry, err);
      });
  }

  private readStructuredQAReport(reportPath?: string): QAReport | null {
    if (!reportPath || !fs.existsSync(reportPath)) {
      return null;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(reportPath, "utf8")) as unknown;
      return QAReportSchema.parse(raw);
    } catch {
      return null;
    }
  }

  private async handleRunCompletion(
    entry: ActiveRunEntry,
    res: AgentRunResult,
  ): Promise<void> {
    this.activeRuns.delete(entry.runId);
    this.scoreboard.release(entry.runId);
    if (this.stopping) {
      if (entry.role === "qa" && entry.createdWorktree) {
        await this.cleanupWorktreeBestEffort(entry.workspace);
      }
      return;
    }

    try {
      const current = this.service.getRun(entry.runId);
      if (isTerminalAgentRunStatus(current.status)) {
        return;
      }

      const finalStatus: AgentRunStatus = res.timedOut
        ? "TIMEOUT"
        : res.exitCode === 0
          ? "COMPLETED"
          : "FAILED";

      let outputCommit: string | null = null;
      let captureMeta: Record<string, unknown> | null = null;

      if (entry.role === "coding" || entry.role === "repair") {
        const isRepo = await isGitRepo(entry.workspace);
        if (isRepo) {
          const capture = await captureWorktreeResult(
            entry.workspace,
            current.baseCommit,
          );
          captureMeta = {
            hasNewCommit: capture.hasNewCommit,
            isDirty: capture.isDirty,
            changedFiles: capture.changedFiles,
            diffStat: capture.diffStat,
          };
          if (capture.hasNewCommit && capture.headCommit) {
            outputCommit = capture.headCommit;
            await anchorRunCommit(
              this.service.paths.repoRoot,
              entry.runId,
              outputCommit,
              entry.taskId,
            );
          }
        }
        if (
          !outputCommit &&
          res.outputCommit &&
          res.outputCommit !== current.baseCommit
        ) {
          outputCommit = res.outputCommit;
          if (await isGitRepo(this.service.paths.repoRoot)) {
            await anchorRunCommit(
              this.service.paths.repoRoot,
              entry.runId,
              outputCommit,
              entry.taskId,
            ).catch(() => {});
          }
        }
      }

      this.service.transitionRun(entry.runId, finalStatus, {
        exitCode: res.exitCode,
        outputCommit,
        summary: res.summary,
        resultJson: {
          ...(captureMeta ? { git: captureMeta } : {}),
          ...(res.artifacts ? { artifacts: res.artifacts } : {}),
          ...(res.tokenUsage ? { tokenUsage: res.tokenUsage } : {}),
        },
      });

      if (entry.role === "coding") {
        const task = this.service.getTask(entry.taskId);
        if (task.status === "EXECUTING") {
          if (finalStatus === "COMPLETED" && outputCommit) {
            // Publish new RCU Snapshot BEFORE transitioning task so downstream validation sees it immediately
            await this.publishSnapshotForCommit(entry.workspace, outputCommit, {
              source: "coding_run",
              taskId: task.id,
              runId: entry.runId,
            });
            this.service.recordCompletion({
              taskId: task.id,
              runId: entry.runId,
              baseCommit: current.baseCommit,
              outputCommit,
              qaStatus: "PENDING",
            });
            this.service.transitionTask(task.id, "QA_PENDING", {
              headCommit: outputCommit,
              reason: "commit_created",
              extraPayload: { runId: entry.runId },
            });
          } else {
            const failureReason =
              finalStatus === "TIMEOUT"
                ? "coding_run_timeout"
                : finalStatus === "FAILED"
                  ? "coding_run_failed"
                  : "no_commit_created";
            this.handleTaskAfterFailedRun(
              task.id,
              "coding",
              entry.runId,
              failureReason,
            );
          }
        }
      } else if (entry.role === "repair") {
        const task = this.service.getTask(entry.taskId);
        if (task.status === "REPAIRING") {
          if (finalStatus === "COMPLETED" && outputCommit) {
            this.service.markTaskQARunsStale(task.id);
            await this.publishSnapshotForCommit(entry.workspace, outputCommit, {
              source: "repair_run",
              taskId: task.id,
              runId: entry.runId,
            });
            this.service.recordCompletion({
              taskId: task.id,
              runId: entry.runId,
              baseCommit: current.baseCommit,
              outputCommit,
              qaStatus: "PENDING",
            });
            this.service.transitionTask(task.id, "QA_PENDING", {
              headCommit: outputCommit,
              reason: "repair_commit_created",
              extraPayload: { runId: entry.runId },
            });
          } else {
            const failureReason =
              finalStatus === "TIMEOUT"
                ? "repair_run_timeout"
                : finalStatus === "FAILED"
                  ? "repair_run_failed"
                  : "no_repair_commit_created";
            this.handleTaskAfterFailedRun(
              task.id,
              "repair",
              entry.runId,
              failureReason,
            );
          }
        }
      } else if (entry.role === "prep") {
        const task = this.service.getTask(entry.taskId);
        if (task.status === "PREPARING" || task.status === "REPREPARING") {
          if (finalStatus === "COMPLETED" && entry.baseSnapshotId) {
            const manifest = this.readStructuredPrepManifest(
              entry.prepManifestPath,
            );
            this.service.recordPreparedManifest(
              task.id,
              entry.baseSnapshotId,
              manifest,
            );
            this.service.transitionTask(task.id, "PREPARED", {
              reason:
                task.status === "REPREPARING"
                  ? "reprepare_completed"
                  : "prep_completed",
              extraPayload: {
                runId: entry.runId,
                baseSnapshotId: entry.baseSnapshotId,
              },
            });

            const actionDepCheck = this.service.checkTaskDependencies(
              task.id,
              "action",
              { requireQaForDependencies: this.requireQaForDependencies },
            );
            if (!actionDepCheck.satisfied) {
              this.service.transitionTask(task.id, "WAITING_DEPENDENCY", {
                reason: "action_deps_unmet",
                extraPayload: {
                  blockingTaskIds: actionDepCheck.blockingTaskIds,
                },
              });
            } else {
              await this.validateTaskInput(task.id);
            }
          } else {
            const failureReason =
              finalStatus === "TIMEOUT" ? "prep_run_timeout" : "prep_run_failed";
            this.handleTaskAfterFailedRun(
              task.id,
              "prep",
              entry.runId,
              failureReason,
            );
          }
        }
      } else if (entry.role === "qa" && entry.qaRunId) {
        const qaRun = this.service.getQARun(entry.qaRunId);
        if (!isTerminalQARunStatus(qaRun.status)) {
          if (finalStatus === "TIMEOUT") {
            this.service.transitionQARun(qaRun.id, "INCONCLUSIVE", {
              summary: res.summary,
            });
            this.service.updateCompletionQaStatus(
              entry.taskId,
              "INCONCLUSIVE",
              qaRun.targetCommit,
            );
          } else {
            const report = this.readStructuredQAReport(entry.qaReportPath);
            let verdict: QAVerdict;
            let summary: string;
            let reportPath: string | null = null;

            if (report) {
              verdict = report.verdict;
              summary = report.summary || res.summary;
              reportPath = entry.qaReportPath ?? null;
            } else {
              verdict = res.exitCode === 0 ? "PASSED" : "FAILED";
              summary = res.summary;
            }

            this.service.transitionQARun(qaRun.id, verdict, {
              summary,
              reportPath,
            });
            this.service.updateCompletionQaStatus(
              entry.taskId,
              verdict,
              qaRun.targetCommit,
            );

            const task = this.service.getTask(entry.taskId);
            if (task.status === "QA_PENDING") {
              if (verdict === "PASSED") {
                this.service.transitionTask(task.id, "QA_PASSED", {
                  reason: "qa_passed",
                  extraPayload: { qaRunId: qaRun.id, runId: entry.runId },
                });
              } else if (verdict === "FAILED") {
                this.service.transitionTask(task.id, "QA_FAILED", {
                  reason: "qa_failed",
                  extraPayload: { qaRunId: qaRun.id, runId: entry.runId },
                });
              }
              // INCONCLUSIVE leaves task in QA_PENDING
            }
          }
        }
      }
    } finally {
      if (entry.baseSnapshotId) {
        this.releaseSnapshotBestEffort(entry.baseSnapshotId);
      }
      if ((entry.role === "qa" || entry.role === "prep") && entry.createdWorktree) {
        await this.cleanupWorktreeBestEffort(entry.workspace);
      }
      this.schedulerLoop.notify();
    }
  }

  private async handleRunError(
    entry: ActiveRunEntry,
    err: unknown,
  ): Promise<void> {
    this.activeRuns.delete(entry.runId);
    this.scoreboard.release(entry.runId);
    if (this.stopping) {
      if (entry.baseSnapshotId) {
        this.releaseSnapshotBestEffort(entry.baseSnapshotId);
      }
      if ((entry.role === "qa" || entry.role === "prep") && entry.createdWorktree) {
        await this.cleanupWorktreeBestEffort(entry.workspace);
      }
      return;
    }

    try {
      const message = err instanceof Error ? err.message : String(err);
      const current = this.service.getRun(entry.runId);
      if (!isTerminalAgentRunStatus(current.status)) {
        this.service.transitionRun(entry.runId, "FAILED", {
          summary: message,
        });
      }

      if (entry.role === "qa" && entry.qaRunId) {
        const qaRun = this.service.getQARun(entry.qaRunId);
        if (!isTerminalQARunStatus(qaRun.status)) {
          this.service.transitionQARun(qaRun.id, "INCONCLUSIVE", {
            summary: `QA worker error: ${message}`,
          });
        }
      } else {
        this.handleTaskAfterFailedRun(
          entry.taskId,
          entry.role,
          entry.runId,
          "worker_runtime_error",
        );
      }
    } finally {
      if (entry.baseSnapshotId) {
        this.releaseSnapshotBestEffort(entry.baseSnapshotId);
      }
      if ((entry.role === "qa" || entry.role === "prep") && entry.createdWorktree) {
        await this.cleanupWorktreeBestEffort(entry.workspace);
      }
      this.schedulerLoop.notify();
    }
  }

  private async cancelRun(runId: string): Promise<AgentRunRecord> {
    const entry = this.activeRuns.get(runId);
    if (entry) {
      this.activeRuns.delete(runId);
    }
    this.scoreboard.release(runId);

    const current = this.service.getRun(runId);
    let updated = current;

    if (!isTerminalAgentRunStatus(current.status)) {
      updated = this.service.transitionRun(runId, "CANCELLED", {
        summary: "Cancelled by user request",
      });
    }

    if (entry) {
      await entry.handle.cancel();
    } else if (
      current.pid &&
      isIssueQWorkerProcess(current.pid, current.id, current.worktreePath)
    ) {
      await terminateProcessTree(current.pid, { graceMs: this.killGraceMs });
    }

    if (current.role === "coding") {
      try {
        const task = this.service.getTask(current.taskId);
        if (task.status === "EXECUTING") {
          this.service.transitionTask(task.id, "ACTION_READY", {
            reason: "run_cancelled",
            extraPayload: { runId },
          });
        }
      } catch {
        // Ignore if task no longer exists or already changed
      }
    } else if (current.role === "repair") {
      try {
        const task = this.service.getTask(current.taskId);
        if (task.status === "REPAIRING") {
          this.service.transitionTask(task.id, "QA_FAILED", {
            reason: "run_cancelled",
            extraPayload: { runId },
          });
        }
      } catch {
        // Ignore
      }
    } else if (current.role === "qa") {
      const qaRun =
        (entry?.qaRunId ? this.service.getQARun(entry.qaRunId) : null) ??
        this.service.getQARunByAgentRunId(runId);
      if (qaRun && !isTerminalQARunStatus(qaRun.status)) {
        this.service.transitionQARun(qaRun.id, "INCONCLUSIVE", {
          summary: "QA run cancelled by user request",
        });
      }
      if (entry?.createdWorktree) {
        await this.cleanupWorktreeBestEffort(entry.workspace);
      }
    } else if (current.role === "prep") {
      this.releaseSnapshotBestEffort(
        entry?.baseSnapshotId ?? current.baseSnapshotId ?? undefined,
      );
      if (entry?.createdWorktree) {
        await this.cleanupWorktreeBestEffort(entry.workspace);
      }
    }

    this.schedulerLoop.notify();
    return updated;
  }

  private async startQaRun(
    input: ReturnType<typeof QaSubmitInputSchema.parse>,
    runId: string,
  ): Promise<QaSubmitOutput> {
    const adapter = this.adapters.get(input.adapter);
    const task = this.service.getTask(input.taskId);
    const repoRoot = this.service.paths.repoRoot;
    const gitRepo = await isGitRepo(repoRoot);
    const targetCommit =
      input.targetCommit ??
      task.headCommit ??
      (gitRepo ? await getHeadCommit(repoRoot) : null) ??
      "HEAD";

    const run = this.service.bindRunInput(runId, targetCommit);

    const qaRun = this.service.createQARun({
      taskId: input.taskId,
      agentRunId: run.id,
      targetCommit,
    });

    const logPath = path.join(this.service.paths.logsDir, `${run.id}.log`);
    const qaReportPath = path.join(
      this.service.paths.artifactsDir,
      `${run.id}.qa.json`,
    );

    let qaWorkspace = repoRoot;
    let createdWorktree = false;
    let handle: AgentRunHandle | undefined;

    if (gitRepo) {
      try {
        const wtManager = new WorktreeManager(
          repoRoot,
          this.service.paths.worktreesDir,
        );
        const wt = await wtManager.create({
          name: `qa-${task.id}-${qaRun.id}`,
          baseRef: targetCommit,
        });
        qaWorkspace = wt.path;
        createdWorktree = true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failedRun = this.service.transitionRun(run.id, "FAILED", {
          logPath,
          summary: `Failed to checkout QA worktree for ${targetCommit}: ${message}`,
        });
        const inconclusiveQa = this.service.transitionQARun(
          qaRun.id,
          "INCONCLUSIVE",
          {
            summary: `Failed to checkout QA worktree for ${targetCommit}: ${message}`,
          },
        );
        return { qaRun: inconclusiveQa, agentRun: failedRun };
      }
    }

    try {
      this.service.transitionRun(run.id, "STARTING", {
        worktreePath: qaWorkspace,
        logPath,
      });

      const env = this.buildWorkerEnv({
        runId: run.id,
        taskId: input.taskId,
        role: "qa",
        workspace: qaWorkspace,
        baseCommit: targetCommit,
        extra: {
          ISSUEQ_QA_REPORT_PATH: qaReportPath,
          ISSUEQ_QA_RUN_ID: qaRun.id,
          ISSUEQ_TARGET_COMMIT: targetCommit,
        },
      });

      this.assertStartupState(run.id);
      handle = await adapter.start({
        runId: run.id,
        taskId: input.taskId,
        role: "qa",
        workspace: qaWorkspace,
        baseCommit: targetCommit,
        instructions: input.instructions,
        timeoutMs: input.timeoutMs,
        logPath,
        env,
      });

      const leaseExpiresAt = new Date(Date.now() + this.leaseMs).toISOString();
      const runningAgentRun = this.service.transitionRun(run.id, "RUNNING", {
        pid: handle.pid ?? null,
        leaseExpiresAt,
      });
      const runningQaRun = this.service.transitionQARun(qaRun.id, "RUNNING");
      this.service.updateCompletionQaStatus(
        input.taskId,
        "RUNNING",
        targetCommit,
      );

      const entry: ActiveRunEntry = {
        runId: run.id,
        taskId: input.taskId,
        role: "qa",
        handle,
        workspace: qaWorkspace,
        createdWorktree,
        qaRunId: qaRun.id,
        qaReportPath,
        startedAtMs: Date.now(),
        timeoutMs: input.timeoutMs,
      };
      this.activeRuns.set(run.id, entry);
      this.scoreboard.rekey(run.id, run.id, createdWorktree);
      this.attachCompletionHandler(entry);

      return { qaRun: runningQaRun, agentRun: runningAgentRun };
    } catch (err) {
      await handle?.cancel().catch(async () => { if (handle?.pid) await terminateProcessTree(handle.pid, { graceMs: this.killGraceMs }); });
      const message = err instanceof Error ? err.message : String(err);
      if (createdWorktree) {
        await this.cleanupWorktreeBestEffort(qaWorkspace);
      }
      const currentRun = this.service.getRun(run.id);
      const failedRun = !isTerminalAgentRunStatus(currentRun.status)
        ? this.service.transitionRun(run.id, "FAILED", { summary: message })
        : currentRun;
      const currentQa = this.service.getQARun(qaRun.id);
      const inconclusiveQa = !isTerminalQARunStatus(currentQa.status)
        ? this.service.transitionQARun(qaRun.id, "INCONCLUSIVE", {
            summary: message,
          })
        : currentQa;
      return { qaRun: inconclusiveQa, agentRun: failedRun };
    }
  }
}
