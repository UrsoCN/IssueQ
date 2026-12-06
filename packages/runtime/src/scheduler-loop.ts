import {
  IssueQueue,
  type IssueQService,
  type ResourceScoreboard,
} from "@issueq/core";
import type {
  AgentRunRecord,
  IssueQueueItem,
  SchedulerStateOutput,
  SpeculationDecision,
} from "@issueq/protocol";

export interface SchedulerLoopOptions {
  service: IssueQService;
  scoreboard: ResourceScoreboard;
  enabled: boolean;
  tickIntervalMs: number;
  requireQaForDependencies?: boolean;
  speculativePrepEnabled?: boolean;
  speculativeBudget?: number;
  needsWorktree?: boolean;
  validateReadyPreparations?: () => Promise<number> | number;
  refreshResources?: () => void;
  suspended?: () => boolean;
  dispatch: (
    item: IssueQueueItem,
    reservationToken: string,
    speculative: boolean,
  ) => Promise<AgentRunRecord>;
}

export class SchedulerLoop {
  private readonly service: IssueQService;
  private readonly scoreboard: ResourceScoreboard;
  private readonly dispatch: SchedulerLoopOptions["dispatch"];
  private readonly validateReadyPreparations?: SchedulerLoopOptions["validateReadyPreparations"];
  private readonly dispatchingTaskIds = new Set<string>();
  private readonly requireQaForDependencies?: boolean;
  private readonly speculativePrepEnabled?: boolean;
  private readonly speculativeBudget?: number;
  private readonly needsWorktree: boolean;
  private readonly refreshResources?: () => void;
  private readonly suspended?: () => boolean;

  private enabled: boolean;
  private running = false;
  private tickIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private tickSettlement: Promise<void> | null = null;
  private pendingNotify = false;
  private lastTickAt: string | null = null;
  private dispatchedCount = 0;
  private lastProcessedSeq = 0;
  private disposed = false;
  private lastSpeculationDecision: SpeculationDecision;

  constructor(options: SchedulerLoopOptions) {
    this.service = options.service;
    this.scoreboard = options.scoreboard;
    this.dispatch = options.dispatch;
    this.validateReadyPreparations = options.validateReadyPreparations;
    this.enabled = options.enabled;
    this.tickIntervalMs = Math.max(50, options.tickIntervalMs);
    this.requireQaForDependencies = options.requireQaForDependencies;
    this.speculativePrepEnabled = options.speculativePrepEnabled;
    this.speculativeBudget = options.speculativeBudget;
    this.needsWorktree = options.needsWorktree ?? true;
    this.refreshResources = options.refreshResources;
    this.suspended = options.suspended;
    this.lastSpeculationDecision = this.service.speculation.decide(this.speculativeBudget ?? this.service.loadConfig().scheduler.speculativeBudget);
  }

  start(): SchedulerStateOutput {
    if (this.disposed) return this.getState();
    this.enabled = true;
    this.running = true;

    if (!this.timer) {
      this.timer = setInterval(() => {
        if (!this.running || this.disposed) return;
        void this.tick();
      }, this.tickIntervalMs);
      this.timer.unref();
    }

    this.notify();
    return this.getState();
  }

  pause(): SchedulerStateOutput {
    this.running = false;
    this.enabled = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    return this.getState();
  }

  stop(): void {
    this.disposed = true;
    this.pause();
  }

  /**
   * Event-driven wake-up trigger. Safe to call rapidly from RPC/completion callbacks.
   */
  notify(): void {
    if (!this.running || this.disposed) return;
    if (this.ticking || this.suspended?.()) {
      this.pendingNotify = true;
      return;
    }
    queueMicrotask(() => {
      if (!this.running || this.disposed) return;
      void this.tick();
    });
  }

  getState(): SchedulerStateOutput {
    return {
      enabled: this.enabled,
      running: this.running,
      tickIntervalMs: this.tickIntervalMs,
      lastTickAt: this.lastTickAt,
      dispatchedCount: this.dispatchedCount,
      lastProcessedSeq: this.lastProcessedSeq,
      speculation: this.lastSpeculationDecision,
    };
  }

  getQueueSnapshot(): IssueQueueItem[] {
    return IssueQueue.build(this.service, {
      requireQaForDependencies: this.requireQaForDependencies,
      speculativePrepEnabled: this.speculativePrepEnabled,
      excludeTaskIds: this.dispatchingTaskIds,
    });
  }

  /** Drain only the tick already admitted; future ticks are blocked by suspension. */
  wait(): Promise<void> { return this.tickSettlement ?? Promise.resolve(); }

  async tick(options: { force?: boolean } = {}): Promise<AgentRunRecord[]> {
    if (this.disposed || this.suspended?.()) return [];
    if (!options.force && !this.running) return [];
    if (this.ticking) {
      this.pendingNotify = true;
      return [];
    }

    this.ticking = true;
    this.pendingNotify = false;
    let settle!: () => void;
    this.tickSettlement = new Promise<void>(resolve => { settle = resolve; });
    const dispatched: AgentRunRecord[] = [];

    try {
      const config = this.service.loadConfig();
      this.service.reconcileAutomationBudgets();
      this.refreshResources?.();
      this.scoreboard.updateLimits({
        concurrency: config.concurrency,
        maxWorktrees: config.maxWorktrees,
      });

      // Consume incremental event cursor so even external SQLite writes advance state cleanly
      try {
        const eventBatch = this.service.readEvents({
          cursor: "scheduler_loop",
          limit: 500,
        });
        this.lastProcessedSeq = eventBatch.lastSeq;
      } catch (error) {
        this.service.recordDiagnostic({ stage: "scheduler_events" }, error);
      }

      // Trigger validation for WAITING_DEPENDENCY / PREPARED tasks whose action deps are now met
      if (this.validateReadyPreparations) {
        try {
          await this.validateReadyPreparations();
        } catch (error) {
          this.service.recordDiagnostic({ stage: "validation" }, error);
        }
      }

      const speculation = this.service.speculation.decide(this.speculativeBudget ?? config.scheduler.speculativeBudget);
      this.lastSpeculationDecision = speculation;
      this.service.speculation.record(speculation);
      this.scoreboard.updateLimits({ speculativeBudget: speculation.effectiveBudget });
      const queue = this.getQueueSnapshot();
      this.lastTickAt = new Date().toISOString();

      for (const item of queue) {
        if (this.disposed || this.suspended?.()) break;
        if (!options.force && !this.running) break;

        const isSpeculative =
          item.role === "prep" && item.status !== "REPREPARING";
        const eligibility = this.scoreboard.canSchedule(
          item.role,
          this.needsWorktree,
          { speculative: isSpeculative },
        );
        if (!eligibility.allowed) {
          if (eligibility.reason?.startsWith("worktree_limit_reached")) {
            break;
          }
          continue;
        }

        const token = `sched:${item.taskId}:${Date.now()}`;
        const reserved = this.scoreboard.acquire(
          token,
          item.role,
          this.needsWorktree,
          { enforceLimits: true, speculative: isSpeculative },
        );
        if (!reserved) {
          continue;
        }

        this.dispatchingTaskIds.add(item.taskId);
        try {
          const run = await this.dispatch(item, token, isSpeculative);
          this.dispatchedCount += 1;
          dispatched.push(run);

          this.service.events.append({
            type: "SCHEDULER_DISPATCHED",
            entityType: "task",
            entityId: item.taskId,
            payload: {
              taskId: item.taskId,
              runId: run.id,
              role: item.role,
              score: item.score,
              downstreamFanout: item.downstreamFanout,
              reason: item.reason,
            },
          });
        } catch (error) {
          this.service.recordDiagnostic({ stage: "dispatch", taskId: item.taskId }, error);
          this.scoreboard.release(token);
        } finally {
          this.dispatchingTaskIds.delete(item.taskId);
        }
      }
    } catch (error) {
      this.service.recordDiagnostic({ stage: "scheduler_tick" }, error);
      if (options.force) throw error;
    } finally {
      this.ticking = false;
      this.tickSettlement = null;
      settle();
      if (this.pendingNotify && this.running && !this.disposed) {
        this.pendingNotify = false;
        this.notify();
      }
    }

    return dispatched;
  }
}
