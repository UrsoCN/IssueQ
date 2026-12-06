import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  IssueQService,
  ResourceScoreboard,
  isTerminalAgentRunStatus,
  isTerminalQARunStatus,
  snapshotResourceHash,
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
  resolveRef,
  runGit,
} from "@issueq/git";
import {
  ArtifactListInputSchema,
  GcInputSchema,
  ArtifactRegisterInputSchema,
  CompletionListInputSchema,
  IntegrationRequestInputSchema,
  IntegrationGetInputSchema,
  IntegrationListInputSchema,
  IntegrationApproveInputSchema,
  EventReadInputSchema,
  IssueQError,
  JsonRpcRequestSchema,
  PreparationReportSchema,
  ReprepareInputManifestSchema,
  WorkflowMetricsInputSchema,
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
  TaskAutomationInputSchema,
  TaskRedoInputSchema,
  RepairInputManifestSchema,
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
  type RunFinalization,
  type SchedulerTickOutput,
  type SnapshotRecord,
  type TaskRecord,
  type TaskStatus,
  type WorkflowStatusOutput,
} from "@issueq/protocol";
import { prepareReprepareInput, assertReprepareInputCurrent } from "./reprepare-input.js";
import {
  AdapterRegistry,
  CliAgentAdapter,
  MockAdapter,
  ShellAdapter,
  CiAdapter,
  parseStructuredCliOutput,
  withPreparationGuidance,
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
import { prepareActionInput, verifyActionArtifacts } from "./action-input.js";
import { collectGarbage, getStorageStatus, refreshWorktreeAccounting } from "./maintenance.js";
import { IntegrationCoordinator } from "./integration.js";
import type { IntegrationRecord } from "@issueq/protocol";

// Queries never participate in mutation drains. event.read is deliberately excluded:
// its optional named cursor advances durable state (event.wait will remain read-only).
const READONLY_RPC_METHODS = new Set([
  "daemon.status", "workflow.status", "workflow.metrics", "config.show", "config.validate",
  "run.status", "task.get", "task.list", "task.dep.list", "task.dep.check", "completion.list",
  "qa.get", "qa.list", "snapshot.get", "snapshot.list", "artifact.list", "scheduler.status",
  "integration.get", "integration.list",
]);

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
  private readonly finalizations = new Map<string, Promise<void>>();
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
  private readonly sockets = new Set<net.Socket>();
  private startedAt: string | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lockAcquired = false;
  private stopping = false;
  private maintenanceRunning = false;
  private mutationBarrier: Promise<void> | null = null;
  private readonly rpcMutations = new Set<Promise<unknown>>();
  private watchdogPromise: Promise<void> | null = null;
  private readonly integrationCoordinator: IntegrationCoordinator;

  constructor(options: SupervisorOptions) {
    this.service = IssueQService.open(options.repoRoot);
    const config = this.service.loadConfig();
    this.service.setRuntimeConfig(config);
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

    this.integrationCoordinator = new IntegrationCoordinator(this.service, this.scoreboard, {
      launchCi: record => this.launchIntegrationCi(record), cleanupWorktree: workspace => this.cleanupWorktreeBestEffort(workspace),
      exclusive: operation => this.exclusiveMutation(operation), stopping: () => this.stopping, suspended: () => this.maintenanceRunning,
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
        options.scheduler?.speculativeBudget,
      needsWorktree: this.schedulerCreateWorktree,
      suspended: () => this.maintenanceRunning,
      validateReadyPreparations: async () => {
        if (this.maintenanceRunning) return 0;
        this.service.reconcileResultValidity();
        await this.reconcileObsoletePreparationWorkers();
        await this.reconcileInvalidResultWorkers();
        await this.reconcileStaleQaWorkers();
        return this.validateReadyPreparations();
      },
      refreshResources: () => refreshWorktreeAccounting(this.service, this.scoreboard, true),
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

    // Serialize stale-lock inspection/removal across launchers. Exclusive file creation
    // alone cannot prevent a second stale reaper from unlinking the new owner's lock.
    this.service.db.transaction(() => acquireSingletonLock(this.service.paths.lockPath, {
      pid: process.pid,
      instanceId: this.instanceId,
      startedAt: this.startedAt!,
      socketPath: this.socketPath,
    })).immediate();
    this.lockAcquired = true;

    try {
      await this.recoverOrphanRuns();
      refreshWorktreeAccounting(this.service, this.scoreboard, true);
      this.service.reconcileResultValidity();
      await this.ensureInitialSnapshot();
      await this.validateReadyPreparations();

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
        if (this.stopping) { socket.destroy(); return; }
        this.sockets.add(socket);
        socket.on("close", () => this.sockets.delete(socket));
        socket.setEncoding("utf8");
        // A client may time out after launch was accepted; its disconnect must not crash the daemon.
        socket.on("error", () => socket.destroy());
        let buffer = "";
        socket.on("data", (chunk) => {
          if (this.stopping) { socket.destroy(); return; }
          buffer += chunk;
          let newlineIdx = buffer.indexOf("\n");
          while (newlineIdx !== -1) {
            const frame = buffer.slice(0, newlineIdx);
            if (Buffer.byteLength(frame, "utf8") > 1024 * 1024) { socket.destroy(); return; }
            const line = frame.trim();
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
          if (Buffer.byteLength(buffer, "utf8") > 1024 * 1024) socket.destroy();
        });
      });

      this.server.on("error", error => this.recordRuntimeError("rpc_server", error));

      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(this.socketPath, () => { this.server!.removeListener("error", reject); resolve(); });
      });

      this.startBackgroundLoops();
      void this.integrationCoordinator.drain();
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
    // A rejected / never-started instance does not own shared Run or filesystem state.
    if (!this.lockAcquired) { this.service.close(); return; }

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }

    await Promise.allSettled(this.service.listActiveRuns().map((run) =>
      this.interruptRun(run.id, "CANCELLED", "Supervisor stopped gracefully", "supervisor_stop")));
    await Promise.allSettled([...this.launchPromises.values()]);
    await Promise.allSettled([...this.finalizations.values()]);
    await this.schedulerLoop.wait();
    await this.watchdogPromise;
    await this.integrationCoordinator.wait();
    this.activeRuns.clear();
    this.scoreboard.clear();

    if (this.server) {
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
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
    this.heartbeatTimer = setInterval(() => this.heartbeatActiveRuns(), this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    this.watchdogTimer = setInterval(() => {
      if (this.stopping || this.maintenanceRunning || this.watchdogPromise) return;
      const current = this.checkExpiredLeases().catch((error: unknown) => {
        this.recordRuntimeError("watchdog", error);
      }).finally(() => { if (this.watchdogPromise === current) this.watchdogPromise = null; });
      this.watchdogPromise = current;
    }, this.leaseCheckIntervalMs);
    this.watchdogTimer.unref();
  }

  private heartbeatActiveRuns(): void {
    if (this.stopping || this.mutationBarrier) return;
    for (const entry of this.activeRuns.values()) {
      if (entry.handle.pid && !isProcessAlive(entry.handle.pid)) continue;
      try { this.service.heartbeatRun(entry.runId, this.leaseMs); }
      catch { /* Ignore transient DB or already-finished run errors. */ }
    }
  }

  /** Error reporting must not become a second unhandled failure (disk / DB / FD exhaustion). */
  private recordRuntimeError(stage: string, error: unknown, runId?: string, taskId?: string): void {
    const barrier = this.mutationBarrier;
    if (barrier) { void barrier.then(() => this.recordRuntimeError(stage, error, runId, taskId)); return; }
    try { this.service.recordDiagnostic({ stage, ...(runId ? { runId } : {}), ...(taskId ? { taskId } : {}) }, error); } catch { /* Best effort if persistence is unavailable. */ }
    try { fs.appendFileSync(path.join(this.service.paths.logsDir, "supervisor-errors.log"), `${toIssueQError(error).message}\n`); } catch { /* Best effort if logging is unavailable. */ }
  }

  private async checkExpiredLeases(): Promise<void> {
    if (this.stopping || this.maintenanceRunning) return;
    void this.integrationCoordinator.drain();
    this.service.reconcileResultValidity();
    await this.reconcileObsoletePreparationWorkers();
    await this.reconcileInvalidResultWorkers();
    await this.reconcileStaleQaWorkers();
    for (const outcome of this.service.listPendingRunFinalizations()) {
      if (!this.finalizations.has(outcome.runId)) await this.replayRunFinalization(outcome);
    }
    for (const run of this.service.listExpiredLeaseRuns()) {
      if (this.stopping) return;
      await this.interruptRun(run.id, "TIMEOUT", "Worker lease expired without heartbeat", "lease_expired");
    }
  }

  private async ensureInitialSnapshot(): Promise<SnapshotRecord | null> {
    const existing = this.service.getLatestSnapshot();
    if (existing) return existing;
    const repoRoot = this.service.paths.repoRoot;
    if (!(await isGitRepo(repoRoot))) return null;
    const head = await getHeadCommit(repoRoot);
    if (!head) return null;
    const files = await captureGitFileHashes(repoRoot, head);
    return this.service.createSnapshot({
      gitCommit: head,
      files,
      metadata: { source: "daemon_startup" },
    });
  }

  private dependencyInput(taskId: string, rootCommit: string) {
    return this.service.getExecutionInput(taskId, rootCommit);
  }

  private readonly capturedSnapshots = new WeakSet<SnapshotRecord>();

  private async resolveTaskInputSnapshot(taskId: string): Promise<SnapshotRecord | null> {
    const repoRoot = this.service.paths.repoRoot;
    if (!(await isGitRepo(repoRoot))) return this.service.getLatestSnapshot();
    const rootCommit = await getHeadCommit(repoRoot);
    if (!rootCommit) throw new IssueQError("GIT_ERROR", "Dependency input requires a committed Git HEAD", { taskId });
    const input = this.dependencyInput(taskId, rootCommit);
    const existing = this.service.snapshots.findInputSnapshot(taskId, input.inputKey);
    if (existing && await resolveRef(repoRoot, `${existing.gitCommit}^{commit}`)) {
      // Repair the create-Snapshot -> anchor-Ref crash window before reusing a cached input.
      await anchorCommitRef(repoRoot, `refs/issueq/inputs/${existing.id}`, existing.gitCommit);
      return existing;
    }
    const commit = await composeDependencyCommit(repoRoot, rootCommit, input.dependencies.map((dep) => dep.commit));
    const files = await captureGitFileHashes(repoRoot, commit);
    if (await getHeadCommit(repoRoot) !== rootCommit || this.dependencyInput(taskId, rootCommit).inputKey !== input.inputKey) {
      throw new IssueQError("DEPENDENCY_UNSATISFIED", "Dependency versions changed while building input; retry", { taskId });
    }
    const snapshot = this.service.createSnapshot({
      kind: "dependency_input", gitCommit: commit, files,
      metadata: { ...input },
    });
    await anchorCommitRef(repoRoot, `refs/issueq/inputs/${snapshot.id}`, commit);
    if (Object.keys(files).length === Object.keys(snapshot.manifest.files).length &&
      Object.entries(files).every(([name, hash]) => snapshot.manifest.files[name] === hash)) this.capturedSnapshots.add(snapshot);
    return snapshot;
  }

  private async validateTaskInput(taskId: string, targetSnapshotId?: string) {
    const snapshot = targetSnapshotId ? this.service.getSnapshot(targetSnapshotId) : await this.resolveTaskInputSnapshot(taskId);
    return this.service.validateTaskPreparation(taskId, snapshot?.id);
  }


  private releaseRunSnapshotBestEffort(runId: string): void {
    this.service.releaseRunSnapshot(runId);
  }

  private readStructuredPrepManifest(entry: ActiveRunEntry): PreparedManifest {
    const fail = (message: string, details: Record<string, unknown> = {}): never => {
      throw new IssueQError("INVALID_INPUT", message, { stage: "preparation_report", runId: entry.runId, reportPath: entry.prepManifestPath, ...details });
    };
    let manifest: PreparedManifest;
    try {
      if (!entry.prepManifestPath) return fail("Preparation report path is missing");
      manifest = PreparationReportSchema.parse(JSON.parse(fs.readFileSync(entry.prepManifestPath, "utf8")));
    } catch (error) {
      return fail("Preparation report is missing or invalid", { cause: toIssueQError(error).message });
    }
    if (manifest.snapshotId !== entry.baseSnapshotId) return fail("Preparation report snapshotId does not match the pinned input");
    const snapshot = this.service.getSnapshot(entry.baseSnapshotId!);
    if (manifest.mode === "patch") {
      const inputPath = path.join(this.service.paths.artifactsDir, entry.runId, "reprepare", "input.json");
      try { assertReprepareInputCurrent(this.service, ReprepareInputManifestSchema.parse(JSON.parse(fs.readFileSync(inputPath, "utf8")))); }
      catch (error) { return fail("Partial Reprepare input is no longer current", { cause: toIssueQError(error).message }); }
    }
    const verifyRead = (read: PreparedManifest["read_set"][number]) => {
      const resourceUri = read.resourceUri; // PreparationReportSchema canonicalizes all repository paths.
      const hash = snapshotResourceHash(snapshot, resourceUri, read.resourceKind);
      if ((read.resourceHash && read.resourceHash !== hash) || (read.readPolicy === "eager" && hash === "MISSING")) {
        return fail("Read Set hash does not match the pinned Snapshot", { resourceUri, expected: hash, actual: read.resourceHash });
      }
      return { ...read, resourceUri, resourceHash: hash };
    };
    manifest.read_set = manifest.read_set.map(verifyRead);
    manifest.artifacts = manifest.artifacts.map(artifact => ({ ...artifact, ...(artifact.read_set ? { read_set: artifact.read_set.map(verifyRead) } : {}) }));
    // Archive validated files before the temporary Prep worktree is removed.
    const roots = [fs.realpathSync(entry.workspace), fs.realpathSync(this.service.paths.artifactsDir)];
    const sources = manifest.artifacts.map((artifact) => {
      let source = path.resolve(entry.workspace, artifact.contentPath);
      try {
        source = fs.realpathSync(source);
        if (!roots.some(root => source === root || source.startsWith(root + path.sep))) {
          return fail("Preparation artifact escapes its workspace and artifact directory", { source });
        }
        if (!fs.statSync(source).isFile()) return fail("Preparation artifact must be a regular file", { source });
        fs.accessSync(source, fs.constants.R_OK);
      } catch (error) { return fail("Preparation artifact is unreadable", { source, cause: toIssueQError(error).message }); }
      return source;
    });
    const archive = path.join(this.service.paths.artifactsDir, entry.runId);
    if (sources.length) fs.mkdirSync(archive, { recursive: true });
    manifest.artifacts = manifest.artifacts.map((artifact, index) => {
      const contentPath = path.join(archive, `${index}-${path.basename(sources[index]!)}`);
      fs.copyFileSync(sources[index]!, contentPath);
      const contentHash = crypto.createHash("sha256").update(fs.readFileSync(contentPath)).digest("hex");
      if (artifact.contentHash && artifact.contentHash !== contentHash) return fail("Artifact hash does not match its reported bytes", { contentPath });
      return { ...artifact, contentPath, contentHash };
    });
    return manifest;
  }

  private async validateReadyPreparations(): Promise<number> {
    const activeTaskIds = new Set<string>(
      this.service.listActiveRuns().map((r) => r.taskId),
    );
    const waiting = this.service.listSchedulingTasks(["WAITING_DEPENDENCY", "PREPARED"]);
    const checker = this.service.getDependencyChecker({ requireQaForDependencies: this.requireQaForDependencies }).prepareBatch();

    let validated = 0;
    for (const task of waiting) {
      if (activeTaskIds.has(task.id)) continue;
      const depCheck = checker.checkTask(task.id, "action");
      if (!depCheck.satisfied) continue;
      try {
        await this.validateTaskInput(task.id);
        validated += 1;
      } catch (error) {
        this.service.recordDiagnostic({ stage: "validation", taskId: task.id }, error);
      }
    }
    return validated;
  }

  private async terminateRecordedWorker(run: AgentRunRecord): Promise<void> {
    let pid = run.pid;
    try {
      const journal = JSON.parse(fs.readFileSync(path.join(this.service.paths.logsDir, `${run.id}.pid.json`), "utf8")) as { runId?: string; pid?: number };
      if (journal.runId === run.id && journal.pid) pid ??= journal.pid;
    } catch { /* Legacy workers have no bootstrap journal. */ }
    if (pid && isIssueQWorkerProcess(pid, run.id, run.worktreePath)) await terminateProcessTree(pid, { graceMs: this.killGraceMs });
  }

  private async syncTaskCommitRef(taskId: string): Promise<void> {
    const repo = this.service.paths.repoRoot;
    if (!(await isGitRepo(repo))) return;
    const ref = `refs/issueq/tasks/${taskId}`;
    const actual = await resolveRef(repo, ref);
    const commit = this.service.getTask(taskId).headCommit;
    if (actual === commit) return;
    if (commit) await anchorCommitRef(repo, ref, commit);
    else if (actual) await runGit(repo, ["update-ref", "-d", ref, actual]);
  }

  private async replayRunFinalization(outcome: RunFinalization): Promise<void> {
    const run = this.service.getRun(outcome.runId);
    await this.finalizeRun(run.id, async () => {
      if (!outcome.capturePending) { this.service.applyRunFinalization(run.id); return; }
      const qa = this.service.getQARunByAgentRunId(run.id);
      const entry: ActiveRunEntry = {
        runId: run.id, taskId: run.taskId, role: run.role, workspace: run.worktreePath ?? this.service.paths.repoRoot,
        createdWorktree: !!run.worktreePath && run.worktreePath !== this.service.paths.repoRoot,
        baseSnapshotId: run.baseSnapshotId ?? undefined, prepManifestPath: path.join(this.service.paths.artifactsDir, `${run.id}.prep.json`),
        qaRunId: qa?.id, qaReportPath: path.join(this.service.paths.artifactsDir, `${run.id}.qa.json`),
        startedAtMs: Date.now(), timeoutMs: 300_000,
        handle: { done: Promise.resolve({ exitCode: 0, summary: "", rawLogPath: "" }), cancel: async () => {} },
      };
      try {
        let recovered: ReturnType<typeof parseStructuredCliOutput> = null;
        try { recovered = parseStructuredCliOutput(fs.readFileSync(path.join(this.service.paths.logsDir, `${run.id}.pid.json.stdout`), "utf8")); }
        catch { /* Legacy / Shell workers do not persist structured stdout. */ }
        if (qa && recovered?.verdict && entry.qaReportPath && !fs.existsSync(entry.qaReportPath)) {
          fs.writeFileSync(entry.qaReportPath, JSON.stringify(recovered.qaReport ?? { verdict: recovered.verdict, summary: recovered.summary ?? "Recovered CLI verdict" }));
        }
        await this.completeRun(entry, { exitCode: outcome.exitCode ?? (outcome.status === "COMPLETED" ? 0 : 1),
          timedOut: outcome.status === "TIMEOUT", summary: recovered?.summary ?? outcome.summary,
          outputCommit: outcome.outputCommit ?? run.outputCommit ?? recovered?.outputCommit,
          artifacts: recovered?.artifacts, tokenUsage: recovered?.tokenUsage, costUsd: recovered?.costUsd, rawLogPath: run.logPath ?? "" });
      } catch (error) {
        const failure = toIssueQError(error);
        this.service.stageRunFinalization({ ...outcome, status: "FAILED", capturePending: false, summary: failure.message, reason: "capture_recovery_failed",
          resultJson: { error: { code: failure.code, message: failure.message, details: failure.details } } });
        this.service.applyRunFinalization(run.id);
      }
    });
  }

  private async recoverOrphanRuns(): Promise<void> {
    for (const run of this.service.listActiveRuns()) {
      await this.terminateRecordedWorker(run);
      try {
        const journal = JSON.parse(fs.readFileSync(path.join(this.service.paths.logsDir, `${run.id}.pid.json`), "utf8")) as { runId?: string; phase?: string; exitCode?: number; interrupted?: boolean };
        if (journal.runId === run.id && journal.phase === "exited" && !journal.interrupted && Number.isInteger(journal.exitCode)) {
          this.service.stageRunFinalization({ runId: run.id, status: journal.exitCode === 0 ? "COMPLETED" : "FAILED",
            exitCode: journal.exitCode, summary: "Recovered durable Worker exit evidence", capturePending: true });
        }
      } catch { /* A running / legacy worker is interrupted below, never assumed successful. */ }
    }
    for (const outcome of this.service.listPendingRunFinalizations()) await this.replayRunFinalization(outcome);
    for (const run of this.service.listUnreconciledTerminalRuns()) {
      const outcome = this.service.stageRunFinalization({ runId: run.id, status: run.status as RunFinalization["status"],
        summary: run.summary ?? "Legacy terminal Run reconciliation", exitCode: run.exitCode,
        outputCommit: run.outputCommit, capturePending: run.status === "COMPLETED", reason: "legacy_terminal_recovery" });
      await this.replayRunFinalization(outcome);
    }
    for (const run of this.service.listActiveRuns()) {
      await this.interruptRun(run.id, "FAILED", "Supervisor startup recovery (supervisor_crash_recovery)", "supervisor_crash_recovery");
    }
    // Observe disk/Git once, then fetch only associated owners (not all terminal history).
    for (const runId of this.service.listTerminalSnapshotPinRuns()) this.service.releaseRunSnapshot(runId);
    const root = path.resolve(this.service.paths.worktreesDir);
    const git = await isGitRepo(this.service.paths.repoRoot);
    const manager = new WorktreeManager(this.service.paths.repoRoot, root);
    const registered = new Set(git ? (await manager.list()).map(item => path.resolve(item.path)) : []);
    const observed = new Set([...registered].filter(target => target.startsWith(root + path.sep)));
    if (fs.existsSync(root) && !fs.lstatSync(root).isSymbolicLink()) {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink()) observed.add(path.join(root, entry.name));
      }
    }
    for (const candidate of this.service.listTerminalWorktreeCleanupCandidates([...observed])) {
      await this.cleanupWorktreeBestEffort(candidate.worktreePath, { registered, owner: candidate });
    }
    if (git) {
      const { stdout } = await runGit(this.service.paths.repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/issueq/tasks/"]);
      const refs = new Map<string, string>();
      for (const line of stdout.split("\n").filter(Boolean)) {
        const [ref, commit] = line.split(" "); if (ref && commit) refs.set(ref.slice("refs/issueq/tasks/".length), commit);
      }
      for (const task of this.service.listTaskRefRecoveryHeads([...refs.keys()])) {
        if ((refs.get(task.taskId) ?? null) !== task.headCommit) await this.syncTaskCommitRef(task.taskId);
      }
    }
    for (const qa of this.service.listActiveQARuns()) {
      this.service.completeQARun(qa.id, { verdict: "INCONCLUSIVE", summary: "Supervisor startup recovery (supervisor_crash_recovery)" });
    }
  }

  private async cleanupWorktreeBestEffort(worktreePath: string, hints: { registered?: ReadonlySet<string>; owner?: { runId: string; taskId: string } } = {}): Promise<void> {
    // Only daemon-owned temporary workspaces are eligible for compensation.
    const target = path.resolve(worktreePath);
    const root = path.resolve(this.service.paths.worktreesDir);
    if (!target.startsWith(root + path.sep) || (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink())) return;
    const manager = new WorktreeManager(this.service.paths.repoRoot, this.service.paths.worktreesDir);
    try {
      const registered = hints.registered ?? new Set((await manager.list()).map(wt => path.resolve(wt.path)));
      if (!registered.has(target)) {
        if (!fs.existsSync(target) || fs.lstatSync(target).isSymbolicLink()) return;
        fs.rmSync(target, { force: true, recursive: true }); // Known partial checkout, no Git metadata to remove.
      } else await manager.remove(target, { force: true });
    } catch (error) {
      let owner = hints.owner;
      try { owner ??= this.service.findWorktreeOwner(target); } catch { /* Error reporting remains best effort. */ }
      // Only compensate an unregistered partial checkout. A failed Git removal may mean a locked worktree.
      try {
        if (!(await manager.list()).some(wt => path.resolve(wt.path) === target)) {
          if (!fs.existsSync(target)) return; // A concurrent removal is not a cleanup failure.
          if (!fs.lstatSync(target).isSymbolicLink()) fs.rmSync(target, { force: true, recursive: true });
        }
      } catch (cleanupError) { this.recordRuntimeError("cleanup", cleanupError, owner?.runId, owner?.taskId); }
      this.recordRuntimeError("cleanup", error, owner?.runId, owner?.taskId);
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
      ISSUEQ_SUPERVISOR_PID: String(process.pid),
      ISSUEQ_SUPERVISOR_INSTANCE: this.instanceId,
      ISSUEQ_SUPERVISOR_LOCK: this.service.paths.lockPath,
      ISSUEQ_WORKER_JOURNAL: path.join(this.service.paths.logsDir, `${params.runId}.pid.json`),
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

  private dispatch(method: string, params: unknown): Promise<unknown> {
    const readonly = READONLY_RPC_METHODS.has(method);
    if (!readonly && this.maintenanceRunning) return Promise.reject(new IssueQError("RESOURCE_LIMIT", "Maintenance or delivery is applying; retry after mutation barrier"));
    const promise = this.dispatchMethod(method, params);
    if (!readonly) {
      this.rpcMutations.add(promise);
      void promise.finally(() => this.rpcMutations.delete(promise)).catch(() => {});
    }
    return promise;
  }

  /** Existing operations drain; new RPC writes reject and new Worker projections wait for release. */
  private async exclusiveMutation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.maintenanceRunning) throw new IssueQError("RESOURCE_LIMIT", "Another mutation barrier is active");
    const existing = [...this.rpcMutations]; // The initiating GC RPC is not registered until this call returns.
    this.maintenanceRunning = true;
    let release: (() => void) | undefined;
    try {
      // First stop new admissions, but let already admitted chains create/await finalizers.
      // Installing the projection barrier earlier would deadlock tick/build -> finalizer -> barrier.
      await Promise.allSettled([...existing, this.schedulerLoop.wait(), this.integrationCoordinator.waitForBuild(), this.watchdogPromise]);
      while (this.launchPromises.size || this.finalizations.size) {
        await Promise.allSettled([...this.launchPromises.values(), ...this.finalizations.values()]);
      }
      // No await between checking drained chains and freezing later worker projections.
      this.mutationBarrier = new Promise<void>(resolve => { release = resolve; });
      return await operation();
    } finally {
      this.mutationBarrier = null; this.maintenanceRunning = false; release?.();
      // A healthy worker must not lose its lease solely because heartbeat writes were frozen.
      this.heartbeatActiveRuns();
      try { refreshWorktreeAccounting(this.service, this.scoreboard, true); }
      catch (error) { this.recordRuntimeError("maintenance_resources", error); }
      this.schedulerLoop.notify();
      void this.integrationCoordinator.drain();
    }
  }

  private async dispatchMethod(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "workflow.metrics": return this.service.metrics.query(WorkflowMetricsInputSchema.parse(params ?? {}));
      case "gc": {
        const { apply } = GcInputSchema.parse(params ?? {});
        if (!apply) return collectGarbage(this.service);
        return this.exclusiveMutation(() => collectGarbage(this.service, true));
      }
      case "config.validate":
        this.service.readConfig();
        return { valid: true };
      case "config.show":
        return this.service.getConfigStatus();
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
      case "task.automation": {
        const updated = this.service.controlTaskAutomation(TaskAutomationInputSchema.parse(params));
        this.schedulerLoop.notify();
        return updated;
      }
      case "task.redo": {
        const updated = this.service.redoTask(TaskRedoInputSchema.parse(params));
        await this.syncTaskCommitRef(updated.id);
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
          } catch (error) {
            this.service.recordDiagnostic({ stage: "snapshot_capture" }, error);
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
        refreshWorktreeAccounting(this.service, this.scoreboard);
        const daemon: DaemonStatusOutput = {
          running: true,
          pid: process.pid,
          socketPath: this.socketPath,
          startedAt: this.startedAt,
          activeRuns: this.activeRuns.size,
        };
        const status: WorkflowStatusOutput = {
          integrations: this.service.integrations.list(),
          automation: this.service.getTaskAutomationStatus(),
          diagnostics: this.service.listDiagnostics(),
          dependencyBlockers: this.service.getDependencyBlockers({ requireQaForDependencies: this.requireQaForDependencies }),
          storage: await getStorageStatus(this.service),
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
      case "integration.request": {
        const input = IntegrationRequestInputSchema.parse(params);
        const rootCommit = await getHeadCommit(this.service.paths.repoRoot);
        if (!rootCommit) throw new IssueQError("GIT_ERROR", "Integration requires a committed Git HEAD");
        const record = this.service.integrations.request(input, { rootCommit });
        void this.integrationCoordinator.drain();
        return record;
      }
      case "integration.get":
        return this.service.integrations.get(IntegrationGetInputSchema.parse(params).integrationId);
      case "integration.list":
        return this.service.integrations.list(IntegrationListInputSchema.parse(params ?? {}));
      case "integration.approve": {
        const input = IntegrationApproveInputSchema.parse(params);
        const record = this.service.integrations.get(input.integrationId);
        if (record.candidate && !record.delivery?.appliedAt) {
          try { await this.integrationCoordinator.assertTarget(record); }
          catch (error) { this.service.integrations.fail(record.id, "approval_binding_changed", { message: toIssueQError(error).message }, true); throw error; }
        }
        const approved = this.service.integrations.approve(input);
        void this.integrationCoordinator.drain();
        return approved;
      }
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
    const adapterName = (item.role === "qa" ? config.workflow.qaAdapter : item.role === "repair" ? config.workflow.repairAdapter : undefined)
      ?? (this.schedulerDefaultAdapter || config.defaultAdapter);
    let instructions = this.buildScheduledInstructions(task);
    if (item.role === "qa") {
      instructions = config.workflow.qaInstructions || `${instructions}\n\nIndependently verify this exact task commit against its acceptance criteria. Write a structured QA report with verdict, summary and defects to ISSUEQ_QA_REPORT_PATH.`;
    } else if (item.role === "repair") {
      const qa = task.currentQaRunId ? this.service.getQARun(task.currentQaRunId) : null;
      instructions = config.workflow.repairInstructions || `${instructions}\n\nRepair the current task commit ${task.headCommit}. Address the authoritative QA report below, run relevant tests, and commit the repair.\n${JSON.stringify(qa?.report ?? { verdict: "FAILED", summary: qa?.summary ?? "QA failed" })}`;
    }
    if ((item.role === "qa" || item.role === "repair") && adapterName === "shell" && !config.workflow[`${item.role}Instructions`].trim()) {
      throw new IssueQError("INVALID_INPUT", "Automatic Shell workers require explicit instructions", { role: item.role });
    }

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
        instructions,
        timeoutMs: this.schedulerTimeoutMs,
        createWorktree: this.schedulerCreateWorktree,
      }),
      { reservationToken, automatic: item.role === "qa" || item.role === "repair" },
    );
  }

  private async admitRun(
    request: { taskId: string; role: AgentRole; adapter: string; createWorktree: boolean; idempotencyKey?: string; targetCommit?: string },
    input: Record<string, unknown>,
    start: (runId: string) => Promise<AgentRunRecord>,
    options: { reservationToken?: string; speculative?: boolean; automatic?: boolean } = {},
  ): Promise<AgentRunRecord> {
    if (this.stopping) throw new IssueQError("DAEMON_UNAVAILABLE", "Supervisor is stopping");
    if (this.maintenanceRunning) throw new IssueQError("RESOURCE_LIMIT", "GC is applying; retry after maintenance");
    refreshWorktreeAccounting(this.service, this.scoreboard);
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
    const speculationDecision = this.service.speculation.decide(this.speculativeBudgetOverride ?? config.scheduler.speculativeBudget);
    this.scoreboard.updateLimits({ concurrency: config.concurrency, maxWorktrees: config.maxWorktrees,
      speculativeBudget: speculationDecision.effectiveBudget });
    const task = this.service.getTask(request.taskId);
    const speculative = options.speculative ?? (request.role === "prep" && task.status !== "REPREPARING" &&
      !this.service.checkTaskDependencies(task.id, "action", { requireQaForDependencies: this.requireQaForDependencies }).satisfied);
    if (speculative) this.service.speculation.record(speculationDecision);
    const token = options.reservationToken ?? `launch:${crypto.randomUUID()}`;
    if (!this.scoreboard.has(token) && !this.scoreboard.acquire(token, request.role, request.createWorktree, { speculative })) {
      const reason = this.scoreboard.canSchedule(request.role, request.createWorktree, { speculative }).reason;
      throw new IssueQError("RESOURCE_LIMIT", `Cannot start worker: ${reason}`, { taskId: task.id, role: request.role, reason });
    }
    let run: AgentRunRecord;
    try {
      run = this.service.createRunRecord({ taskId: task.id, role: request.role, adapter: adapter.name,
        automatic: options.automatic,
        speculative,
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
      this.service.recordDiagnostic({ stage: "startup", taskId: run.taskId, runId: run.id }, error);
      const current = this.service.getRun(run.id);
      if (!isTerminalAgentRunStatus(current.status)) {
        const failure = toIssueQError(error);
        this.service.finishInterruptedRun(run.id, "FAILED", failure.message, "worker_startup_failed", { resultJson: { error: { code: failure.code, message: failure.message, details: failure.details } } });
      }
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
    allowedStatuses ??= run.status === "RUNNING" ? run.role === "coding" ? ["EXECUTING"] : run.role === "repair" ? ["REPAIRING"] : run.role === "prep" ? ["PREPARING", "REPREPARING"] : undefined : undefined;
    if (run.role === "prep" && run.preparationSpecificationKey !== this.service.getTaskSpecificationKey(task.id)) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Preparation task specification changed before activation");
    if ((run.role === "coding" || run.role === "repair") && run.inputValid === false) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Run input was superseded before activation", { runId });
    if (this.stopping || isTerminalAgentRunStatus(run.status) || (allowedStatuses && !allowedStatuses.includes(task.status))) {
      throw new IssueQError("INVALID_STATE_TRANSITION", "Worker claim was cancelled or task changed before startup", { runId, taskId: task.id, status: task.status });
    }
  }

  private async assertActionInput(runId: string, snapshot: SnapshotRecord | null): Promise<void> {
    if (!this.service.isRunInputCurrent(runId)) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Run input was superseded before activation", { runId });
    if (snapshot?.kind === "dependency_input") {
      const rootCommit = snapshot.manifest.metadata?.["rootCommit"] as string;
      const head = await getHeadCommit(this.service.paths.repoRoot);
      const taskId = this.service.getRun(runId).taskId;
      if (head !== rootCommit || this.dependencyInput(taskId, rootCommit).inputKey !== snapshot.manifest.metadata?.["inputKey"] ||
          !this.service.checkTaskDependencies(taskId, "action", { requireQaForDependencies: this.requireQaForDependencies }).satisfied) {
        throw new IssueQError("DEPENDENCY_UNSATISFIED", "Dependency versions changed before Action execution; retry", { taskId });
      }
    }
    this.assertStartupState(runId);
  }

  private spawnRun(input: ReturnType<typeof RunSpawnInputSchema.parse>, options: { reservationToken?: string; automatic?: boolean } = {}): Promise<AgentRunRecord> {
    if (input.role === "prep") return this.prepareTask(TaskPrepareInputSchema.parse(input), options);
    if (input.role === "qa") return this.submitQa(QaSubmitInputSchema.parse(input), options).then((result) => result.agentRun);
    return this.admitRun(input, input,
      (runId) => this.startActionRun(input, { runId, reservationToken: runId }), options);
  }

  private async submitQa(input: ReturnType<typeof QaSubmitInputSchema.parse>, options: { reservationToken?: string; automatic?: boolean } = {}): Promise<QaSubmitOutput> {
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
    if (!input.createWorktree || !(await isGitRepo(repoRoot))) {
      throw new IssueQError("INVALID_INPUT", "Preparation requires a committed Git repository and an isolated worktree", { stage: "preparation_input", taskId: task.id });
    }
    const baseSnapshot = input.snapshotId ? this.service.getSnapshot(input.snapshotId) : await this.resolveTaskInputSnapshot(task.id);
    if (!baseSnapshot) throw new IssueQError("INVALID_INPUT", "Preparation requires a valid Git Snapshot");
    const expectedFiles = baseSnapshot.manifest.files;
    const actualFiles = this.capturedSnapshots.has(baseSnapshot) ? expectedFiles : await captureGitFileHashes(repoRoot, baseSnapshot.gitCommit);
    if (Object.keys(actualFiles).length !== Object.keys(expectedFiles).length ||
        Object.entries(actualFiles).some(([name, hash]) => expectedFiles[name] !== hash)) {
      throw new IssueQError("INVALID_INPUT", "Snapshot file hashes do not match its Git commit", { stage: "preparation_input", snapshotId: baseSnapshot.id });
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
      this.service.pinSnapshotReference(baseSnapshot.id, run.id);
      snapshotPinned = true;
      const wtManager = new WorktreeManager(repoRoot, this.service.paths.worktreesDir);
      workspace = wtManager.pathFor(`prep-${input.taskId}-${run.id}`);
      createdWorktree = true;
      this.service.transitionRun(run.id, "CREATED", { worktreePath: workspace, logPath });
      const wt = await wtManager.create({ name: `prep-${input.taskId}-${run.id}`, baseRef: baseSnapshot.gitCommit });
      workspace = wt.path;
      createdWorktree = true;
      const rootCommit = await getHeadCommit(repoRoot);
      if (!rootCommit) throw new IssueQError("GIT_ERROR", "Reprepare requires committed HEAD");
      const preparationStatus = this.service.getTask(task.id).status;
      const partial = preparationStatus === "REPREPARING" ? prepareReprepareInput(this.service, task.id, run.id, baseSnapshot, rootCommit) : null;
      const assertInputs = () => { this.assertStartupState(run.id); if (partial) assertReprepareInputCurrent(this.service, partial.manifest); };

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
          ...(partial ? { ISSUEQ_REPREPARE_INPUT_PATH: partial.manifestPath } : {}),
        },
      });

      this.assertStartupState(run.id, ["BACKLOG", "READY", "REPREPARING"]);
      const request = {
        runId: run.id,
        taskId: input.taskId,
        role: "prep" as const,
        workspace,
        baseCommit: baseSnapshot.gitCommit,
        snapshotId: baseSnapshot.id,
        instructions: input.instructions,
        timeoutMs: input.timeoutMs,
        logPath,
        env,
      };
      handle = await adapter.start(adapter.instructionsFormat === "command" ? request : withPreparationGuidance(request));

      const leaseExpiresAt = new Date(Date.now() + this.leaseMs).toISOString();
      const runningRecord = this.service.transitionRun(run.id, "RUNNING", {
        pid: handle.pid ?? null,
        leaseExpiresAt,
      });

      this.assertStartupState(run.id, ["BACKLOG", "READY", "REPREPARING"]);
      const currentStatus = this.service.getTask(task.id).status;
      if ((preparationStatus === "REPREPARING") !== (currentStatus === "REPREPARING")) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Preparation mode changed before activation");
      if (currentStatus === "BACKLOG" || currentStatus === "READY") {
        this.service.transitionTask(task.id, "PREPARING", {
          reason: options.speculative
            ? "speculative_prep_scheduled"
            : "prep_scheduled",
          extraPayload: { runId: run.id, baseSnapshotId: baseSnapshot.id },
        });
      }

      if (partial && await getHeadCommit(repoRoot) !== rootCommit) throw new IssueQError("DEPENDENCY_UNSATISFIED", "HEAD changed before partial Prep activation");
      await handle.activate?.(assertInputs);
      assertInputs();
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
      refreshWorktreeAccounting(this.service, this.scoreboard, true);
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
        this.releaseRunSnapshotBestEffort(run.id);
      }
      const failure = toIssueQError(err);
      const obsolete = this.service.getRun(run.id).preparationSpecificationKey !== this.service.getTaskSpecificationKey(task.id);
      this.service.finishInterruptedRun(run.id, obsolete ? "CANCELLED" : "FAILED", failure.message, obsolete ? "preparation_specification_changed" : "prep_startup_failed", { resultJson: { error: { code: failure.code, message: failure.message, details: failure.details } } });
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
    let task = this.service.getTask(input.taskId);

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
    task = this.service.getTask(input.taskId);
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
      if (inputSnapshot) this.service.pinSnapshotReference(inputSnapshot.id, run.id);
      if (input.createWorktree && gitRepo && baseCommit) {
        const wtManager = new WorktreeManager(
          repoRoot,
          this.service.paths.worktreesDir,
        );
        workspace = wtManager.pathFor(`${input.taskId}-${run.id}`);
        createdWorktree = true;
        this.service.transitionRun(run.id, "CREATED", { worktreePath: workspace, logPath });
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
      const actionInput = inputSnapshot ? prepareActionInput(this.service, run.id, inputSnapshot, workspace) : null;
      if (actionInput) env["ISSUEQ_ACTION_INPUT_PATH"] = actionInput.manifestPath;
      task = this.service.getTask(input.taskId);
      if (input.role === "repair" && task.headCommit !== baseCommit) throw new IssueQError("DEPENDENCY_UNSATISFIED", "Repair target changed before startup");
      const qa = input.role === "repair" && task.currentQaRunId ? this.service.getQARun(task.currentQaRunId) : null;
      if (input.role === "repair" && run.automatic && (!qa || qa.targetCommit !== task.headCommit || qa.reportedVerdict !== "FAILED")) {
        throw new IssueQError("INVALID_STATE_TRANSITION", "Automatic Repair requires authoritative failed QA for this commit", { taskId: task.id });
      }
      const repairInput = input.role === "repair" && baseCommit ? RepairInputManifestSchema.parse({
        runId: run.id, taskId: task.id, targetCommit: baseCommit, qaRunId: qa?.id ?? null,
        qaReport: qa?.report ?? { verdict: "FAILED", summary: qa?.summary ?? "Manual repair requested" },
        acceptanceCriteria: task.acceptanceCriteria,
      }) : undefined;
      const repairSpecification = input.role === "repair" ? this.service.getTaskSpecificationKey(task.id) : null;
      const assertRepairInput = () => {
        if (input.role !== "repair") return;
        const latest = this.service.getTask(input.taskId);
        if (latest.headCommit !== baseCommit || latest.currentQaRunId !== (qa?.id ?? null) || this.service.getTaskSpecificationKey(latest.id) !== repairSpecification) {
          throw new IssueQError("DEPENDENCY_UNSATISFIED", "Repair input changed before activation");
        }
      };
      if (repairInput) {
        const repairPath = path.join(this.service.paths.artifactsDir, `${run.id}.repair-input.json`);
        fs.writeFileSync(repairPath, JSON.stringify(repairInput));
        env["ISSUEQ_REPAIR_INPUT_PATH"] = repairPath;
      }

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
        actionInput: actionInput?.manifest,
        repairInput,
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
      this.assertStartupState(run.id, input.role === "coding" ? ["READY", "ACTION_READY"] : input.role === "repair" ? ["QA_FAILED"] : undefined);
      task = this.service.getTask(input.taskId);
      assertRepairInput();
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

      // Adapters may wait for bootstrap readiness. Check at the execution barrier too.
      await this.assertActionInput(run.id, inputSnapshot);
      assertRepairInput();
      await handle.activate?.(async () => {
        await this.assertActionInput(run.id, inputSnapshot);
        assertRepairInput();
        if (actionInput) verifyActionArtifacts(actionInput.manifest);
      });
      this.assertStartupState(run.id);
      assertRepairInput();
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
      refreshWorktreeAccounting(this.service, this.scoreboard, true);
      if (options.reservationToken) {
        this.scoreboard.rekey(options.reservationToken, run.id, createdWorktree);
      }

      this.attachCompletionHandler(entry);

      return runningRecord;
    } catch (err) {
      await handle?.cancel().catch(async () => { if (handle?.pid) await terminateProcessTree(handle.pid, { graceMs: this.killGraceMs }); });
      if (inputSnapshot) this.releaseRunSnapshotBestEffort(run.id);
      if (options.reservationToken) {
        this.scoreboard.release(options.reservationToken);
      }
      const currentRun = this.service.getRun(run.id);
      if (!isTerminalAgentRunStatus(currentRun.status)) {
        this.service.finishInterruptedRun(run.id, "FAILED", err instanceof Error ? err.message : String(err), "worker_startup_failed");
      }
      if (createdWorktree) {
        await this.cleanupWorktreeBestEffort(workspace);
      }
      throw err;
    }
  }

  private async launchIntegrationCi(record: IntegrationRecord): Promise<void> {
    const build = record.build!; const candidate = record.candidate!;
    const launch = (async () => {
      let handle: AgentRunHandle | undefined;
      try {
        this.assertStartupState(build.runId);
        this.service.transitionRun(build.runId, "STARTING");
        const env = this.buildWorkerEnv({ runId: build.runId, taskId: record.taskId, role: "integrator", workspace: build.worktreePath, baseCommit: candidate.commit });
        handle = await new CiAdapter(record.ciCommand, { killGraceMs: this.killGraceMs }).start({
          runId: build.runId, taskId: record.taskId, role: "integrator", workspace: build.worktreePath, baseCommit: candidate.commit,
          snapshotId: candidate.snapshotId, instructions: "", timeoutMs: record.timeoutMs, logPath: build.logPath, env,
        });
        this.service.transitionRun(build.runId, "RUNNING", { pid: handle.pid ?? null, leaseExpiresAt: new Date(Date.now() + this.leaseMs).toISOString() });
        await handle.activate?.(async () => {
          this.assertStartupState(build.runId);
          await this.integrationCoordinator.assertTarget(record);
          if (await getHeadCommit(build.worktreePath) !== candidate.commit) throw new IssueQError("INVALID_INPUT", "CI candidate changed before execution");
        });
        this.assertStartupState(build.runId);
        const entry: ActiveRunEntry = { runId: build.runId, taskId: record.taskId, role: "integrator", handle, workspace: build.worktreePath,
          createdWorktree: true, baseSnapshotId: candidate.snapshotId, startedAtMs: Date.now(), timeoutMs: record.timeoutMs };
        this.activeRuns.set(build.runId, entry);
        refreshWorktreeAccounting(this.service, this.scoreboard, true);
        this.attachCompletionHandler(entry);
        return this.service.getRun(build.runId);
      } catch (error) {
        await handle?.cancel();
        throw error;
      }
    })();
    this.launchPromises.set(build.runId, launch);
    try { await launch; } finally { this.launchPromises.delete(build.runId); }
  }

  private attachCompletionHandler(entry: ActiveRunEntry): void {
    void entry.handle.done
      .then(async (res) => {
        await this.handleRunCompletion(entry, res);
      })
      .catch(async (err) => {
        await this.handleRunError(entry, err);
      }).catch((error: unknown) => {
        this.recordRuntimeError("finalization", error, entry.runId, entry.taskId);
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

  private handleRunCompletion(entry: ActiveRunEntry, res: AgentRunResult): Promise<void> {
    return this.finalizeRun(entry.runId, async () => {
      try { await this.completeRun(entry, res); }
      catch (error) {
        const failure = toIssueQError(error);
        this.service.finishInterruptedRun(entry.runId, "FAILED", failure.message, "worker_result_invalid",
          { exitCode: res.exitCode, resultJson: { error: { code: failure.code, message: failure.message, details: failure.details } } });
      }
    });
  }

  private async completeRun(entry: ActiveRunEntry, res: AgentRunResult): Promise<void> {
    const current = this.service.getRun(entry.runId);
    const status = res.timedOut ? "TIMEOUT" : res.exitCode === 0 ? "COMPLETED" : "FAILED";
    let outcome = this.service.stageRunFinalization({
      runId: entry.runId, status, exitCode: res.exitCode, summary: res.summary,
      capturePending: true, requireQaForDependencies: this.requireQaForDependencies,
      resultJson: { ...(res.artifacts ? { artifacts: res.artifacts } : {}), ...(res.tokenUsage ? { tokenUsage: res.tokenUsage } : {}), ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}) },
    });
    // A ready decision (including a cancellation) always wins over replayed capture.
    if (!outcome.capturePending) { this.service.applyRunFinalization(entry.runId); return; }

    if (status === "COMPLETED" && (entry.role === "coding" || entry.role === "repair")) {
      let outputCommit = isTerminalAgentRunStatus(current.status) ? current.outputCommit : null;
      const gitRepo = await isGitRepo(this.service.paths.repoRoot);
      if (!outputCommit && (!isTerminalAgentRunStatus(current.status) ||
          (current.worktreePath && current.worktreePath !== this.service.paths.repoRoot)) && await isGitRepo(entry.workspace)) {
        const capture = await captureWorktreeResult(entry.workspace, current.baseCommit);
        outcome.resultJson = { ...outcome.resultJson, git: { hasNewCommit: capture.hasNewCommit, isDirty: capture.isDirty, changedFiles: capture.changedFiles, diffStat: capture.diffStat } };
        if (capture.hasNewCommit) outputCommit = capture.headCommit;
      }
      outputCommit ??= res.outputCommit && res.outputCommit !== current.baseCommit ? res.outputCommit : null;
      if (!outputCommit && gitRepo) outputCommit = await resolveRef(this.service.paths.repoRoot, `refs/issueq/runs/${entry.runId}`);
      if (outputCommit) {
        if (gitRepo) {
          // Only the Run ref is authoritative before the transaction. Never roll a newer Task ref back during replay.
          await anchorRunCommit(this.service.paths.repoRoot, entry.runId, outputCommit);
          // Persist the captured reference before asynchronous hash collection.
          outcome = this.service.stageRunFinalization({ ...outcome, outputCommit });
          outcome.snapshot = { kind: "task_result", contractHashes: {}, gitCommit: outputCommit, files: await captureGitFileHashes(this.service.paths.repoRoot, outputCommit) };
        }
        outcome.outputCommit = outputCommit;
      } else outcome.reason = "no_commit_created";
    } else if (status === "COMPLETED" && entry.role === "prep") {
      if (await getHeadCommit(entry.workspace) !== current.baseCommit ||
          (await runGit(entry.workspace, ["diff", "--name-only", "HEAD", "--"])).stdout.trim()) {
        throw new IssueQError("INVALID_INPUT", "Preparation modified tracked files or created a commit", { stage: "preparation_readonly", runId: entry.runId });
      }
      const manifest = this.readStructuredPrepManifest(entry);
      if (manifest.mode === "patch") {
        const partial = ReprepareInputManifestSchema.parse(JSON.parse(fs.readFileSync(path.join(this.service.paths.artifactsDir, entry.runId, "reprepare", "input.json"), "utf8")));
        if (await getHeadCommit(this.service.paths.repoRoot) !== partial.executionInput.rootCommit) {
          throw new IssueQError("DEPENDENCY_UNSATISFIED", "Repository input moved while partial Prep was running", { runId: entry.runId });
        }
        assertReprepareInputCurrent(this.service, partial);
      }
      outcome.preparation = { baseSnapshotId: entry.baseSnapshotId!, manifest: { ...manifest, snapshotId: entry.baseSnapshotId! } };
    } else if (entry.role === "integrator") {
      const record = this.service.integrations.forRun(entry.runId);
      if (record?.validation && record.candidate) {
        outcome.integration = { integrationId: record.id, validationId: record.validation.id, candidateKey: record.candidate.key,
          report: await this.integrationCoordinator.validateResult(record, res.exitCode, status === "TIMEOUT", res.summary) };
      }
    } else if (entry.role === "qa" && entry.qaRunId) {
      const report = status === "TIMEOUT" ? null : this.readStructuredQAReport(entry.qaReportPath);
      const verdict: QAVerdict = status === "TIMEOUT" ? "INCONCLUSIVE" : report?.verdict ?? (current.automatic ? "INCONCLUSIVE" : res.exitCode === 0 ? "PASSED" : "FAILED");
      outcome.qa = { qaRunId: entry.qaRunId, verdict, summary: report?.summary || res.summary, reportPath: report ? entry.qaReportPath : null, ...(report ? { report } : {}) };
    }
    outcome = this.service.stageRunFinalization({ ...outcome, capturePending: false });
    this.service.applyRunFinalization(entry.runId);
    if (entry.role === "coding" || entry.role === "repair") await this.syncTaskCommitRef(entry.taskId);
    // Async input composition is separate; PREPARED remains safe and resumable after a crash.
    if (entry.role === "prep" && this.service.getTask(entry.taskId).status === "PREPARED") await this.validateTaskInput(entry.taskId);
  }

  private handleRunError(entry: ActiveRunEntry, error: unknown): Promise<void> {
    const failure = toIssueQError(error);
    return this.finalizeRun(entry.runId, () => {
      this.recordRuntimeError("worker", error, entry.runId, entry.taskId);
      this.service.finishInterruptedRun(entry.runId, "FAILED", failure.message, "worker_runtime_error",
        { resultJson: { error: { code: failure.code, message: failure.message, details: failure.details } } });
    });
  }

  private finalizeRun(runId: string, operation: () => void | Promise<void>): Promise<void> {
    if (!this.service.db.open) return Promise.resolve();
    const pending = this.finalizations.get(runId);
    if (pending) return pending;
    const barrier = this.mutationBarrier;
    const promise = Promise.resolve().then(async () => {
      await barrier;
      await operation();
    }).finally(async () => {
      const run = this.service.getRun(runId);
      if (!isTerminalAgentRunStatus(run.status)) return; // Keep pending intents, worktrees and pins for replay.
      if ((run.role === "qa" || run.role === "prep" || run.role === "integrator" || run.status !== "COMPLETED") && run.worktreePath && run.worktreePath !== this.service.paths.repoRoot) {
        await this.cleanupWorktreeBestEffort(run.worktreePath);
      }
      this.releaseRunSnapshotBestEffort(runId);
      this.activeRuns.delete(runId);
      this.scoreboard.release(runId);
      refreshWorktreeAccounting(this.service, this.scoreboard, true);
      this.schedulerLoop.notify();
      void this.integrationCoordinator.drain();
    }).finally(() => { this.finalizations.delete(runId); });
    this.finalizations.set(runId, promise);
    return promise;
  }

  private interruptRun(runId: string, status: "CANCELLED" | "TIMEOUT" | "FAILED", summary: string, reason: string): Promise<void> {
    return this.finalizeRun(runId, async () => {
      const run = this.service.getRun(runId);
      if (isTerminalAgentRunStatus(run.status)) return;
      const entry = this.activeRuns.get(runId);
      if (entry) {
        await entry.handle.cancel().catch(async () => {
          if (entry.handle.pid) await terminateProcessTree(entry.handle.pid, { graceMs: this.killGraceMs });
        });
      } else if (this.launchPromises.has(runId)) {
        // Close the durable claim before waiting for asynchronous startup to roll back its handle.
        this.service.finishInterruptedRun(runId, status, summary, reason);
        await this.launchPromises.get(runId)!.catch(() => {});
      } else {
        await this.terminateRecordedWorker(run);
      }
      this.service.finishInterruptedRun(runId, status, summary, reason);
    });
  }

  private async cancelRun(runId: string): Promise<AgentRunRecord> {
    const run = this.service.getRun(runId);
    const workflow = this.service.loadConfig().workflow;
    if (!isTerminalAgentRunStatus(run.status) && (workflow.autoQa || workflow.autoRepair)) this.service.pauseTaskAutomation(run.taskId);
    await this.interruptRun(runId, "CANCELLED", "Cancelled by user request", "run_cancelled");
    return this.service.getRun(runId);
  }

  private async reconcileObsoletePreparationWorkers(): Promise<void> {
    for (const run of this.service.listActiveRuns()) if (run.role === "prep" && run.preparationSpecificationKey !== this.service.getTaskSpecificationKey(run.taskId)) {
      await this.interruptRun(run.id, "CANCELLED", "Preparation task specification became obsolete", "preparation_specification_changed");
    }
  }

  private async reconcileInvalidResultWorkers(): Promise<void> {
    for (const entry of this.activeRuns.values()) {
      if (["coding", "repair"].includes(entry.role) && !this.service.isRunInputCurrent(entry.runId)) {
        await this.interruptRun(entry.runId, "CANCELLED", "Execution dependency input was superseded", "input_superseded");
      }
    }
  }

  private async reconcileStaleQaWorkers(): Promise<void> {
    for (const entry of this.activeRuns.values()) {
      if (entry.role !== "qa" || !entry.qaRunId || !this.service.getRun(entry.runId).automatic) continue;
      const qa = this.service.getQARun(entry.qaRunId);
      const task = this.service.getTask(entry.taskId);
      if (qa.status === "STALE" || task.headCommit !== qa.targetCommit || task.currentQaRunId !== qa.id) {
        await this.interruptRun(entry.runId, "CANCELLED", "Automatic QA was superseded", "qa_superseded");
      }
    }
  }

  private assertAutomaticQaInput(runId: string, qaRunId: string): void {
    if (!this.service.getRun(runId).automatic) return;
    const qa = this.service.getQARun(qaRunId);
    const task = this.service.getTask(qa.taskId);
    this.service.assertTaskResultCurrent(task.id);
    if (task.headCommit !== qa.targetCommit || task.currentQaRunId !== qa.id || qa.status === "STALE") {
      throw new IssueQError("INVALID_STATE_TRANSITION", "Automatic QA input changed before execution", { runId, qaRunId });
    }
  }

  private async startQaRun(
    input: ReturnType<typeof QaSubmitInputSchema.parse>,
    runId: string,
  ): Promise<QaSubmitOutput> {
    const adapter = this.adapters.get(input.adapter);
    const task = this.service.getTask(input.taskId);
    const repoRoot = this.service.paths.repoRoot;
    const gitRepo = await isGitRepo(repoRoot);
    const requestedCommit =
      input.targetCommit ??
      task.headCommit ??
      (gitRepo ? await getHeadCommit(repoRoot) : null) ??
      "HEAD";
    const targetCommit = gitRepo ? await resolveRef(repoRoot, `${requestedCommit}^{commit}`) ?? requestedCommit : requestedCommit;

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
        qaWorkspace = wtManager.pathFor(`qa-${task.id}-${qaRun.id}`);
        createdWorktree = true;
        this.service.transitionRun(run.id, "CREATED", { worktreePath: qaWorkspace, logPath });
        const wt = await wtManager.create({
          name: `qa-${task.id}-${qaRun.id}`,
          baseRef: targetCommit,
        });
        qaWorkspace = wt.path;
        createdWorktree = true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.service.recordDiagnostic({ stage: "qa_checkout", taskId: task.id, runId: run.id }, err);
        const failedRun = this.service.finishInterruptedRun(run.id, "FAILED", `Failed to checkout QA worktree for ${targetCommit}: ${message}`, "qa_checkout_failed");
        if (createdWorktree) await this.cleanupWorktreeBestEffort(qaWorkspace);
        const inconclusiveQa = this.service.getQARun(qaRun.id);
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
      if (this.service.getTask(task.id).currentQaRunId === qaRun.id) {
        this.service.updateCompletionQaStatus(input.taskId, "RUNNING", targetCommit);
      }

      this.assertAutomaticQaInput(run.id, qaRun.id);
      await handle.activate?.(() => { this.assertStartupState(run.id); this.assertAutomaticQaInput(run.id, qaRun.id); });
      this.assertStartupState(run.id);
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
      refreshWorktreeAccounting(this.service, this.scoreboard, true);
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
        ? this.service.finishInterruptedRun(run.id, "FAILED", message, "qa_startup_failed")
        : currentRun;
      const inconclusiveQa = this.service.completeQARun(qaRun.id, { verdict: "INCONCLUSIVE", summary: message });
      return { qaRun: inconclusiveQa, agentRun: failedRun };
    }
  }
}
