import type {
  AgentRole,
  IssueQueueItem,
  TaskRecord,
} from "@issueq/protocol";
import type { DependencyCheckerOptions } from "./dag.js";
import type { IssueQService } from "./service.js";
import { automaticTaskEligible } from "./automation.js";

export interface PriorityCalculatorOptions {
  downstreamWeight?: number;
  waitTimeBoostPerSec?: number;
  maxWaitTimeBoost?: number;
}

const ROLE_TIER_SCORE: Record<AgentRole, number> = {
  coding: 1000,
  repair: 800,
  qa: 600,
  integrator: 500,
  prep: 200,
  planner: 100,
};

export interface PriorityScoreBreakdown {
  roleTier: number;
  basePriority: number;
  downstreamFanout: number;
  fanoutBonus: number;
  waitSeconds: number;
  waitBonus: number;
  score: number;
  reason: string;
}

export class PriorityCalculator {
  private readonly downstreamWeight: number;
  private readonly waitTimeBoostPerSec: number;
  private readonly maxWaitTimeBoost: number;

  constructor(options: PriorityCalculatorOptions = {}) {
    this.downstreamWeight = options.downstreamWeight ?? 15;
    this.waitTimeBoostPerSec = options.waitTimeBoostPerSec ?? 0.5;
    this.maxWaitTimeBoost = options.maxWaitTimeBoost ?? 40;
  }

  scoreTask(params: {
    task: TaskRecord;
    role: AgentRole;
    downstreamFanout: number;
    nowMs?: number;
    roleTierOverride?: number;
  }): PriorityScoreBreakdown {
    const nowMs = params.nowMs ?? Date.now();
    const roleTier =
      params.roleTierOverride ?? ROLE_TIER_SCORE[params.role] ?? 100;
    const basePriority = params.task.priority;
    const downstreamFanout = Math.max(0, params.downstreamFanout);
    const fanoutBonus = downstreamFanout * this.downstreamWeight;

    const referenceTime = Date.parse(params.task.updatedAt || params.task.createdAt);
    const waitSeconds = Number.isFinite(referenceTime)
      ? Math.max(0, (nowMs - referenceTime) / 1000)
      : 0;
    const waitBonus = Math.min(
      waitSeconds * this.waitTimeBoostPerSec,
      this.maxWaitTimeBoost,
    );

    const rawScore = roleTier + basePriority + fanoutBonus + waitBonus;
    const score = Math.round(rawScore * 100) / 100;

    const reason = [
      `tier(${params.role})=${roleTier}`,
      `prio=${basePriority}`,
      `fanout=${downstreamFanout}*${this.downstreamWeight}`,
      `wait=+${Math.round(waitBonus * 10) / 10}`,
    ].join(" ");

    return {
      roleTier,
      basePriority,
      downstreamFanout,
      fanoutBonus,
      waitSeconds: Math.round(waitSeconds * 100) / 100,
      waitBonus: Math.round(waitBonus * 100) / 100,
      score,
      reason,
    };
  }
}

export interface IssueQueueOptions extends DependencyCheckerOptions {
  calculator?: PriorityCalculator;
  nowMs?: number;
  excludeTaskIds?: ReadonlySet<string>;
  speculativePrepEnabled?: boolean;
}

/**
 * Deterministic Issue Queue:
 * - Action-ready tasks (ACTION_READY, or READY with action deps met) -> role "coding" (tier 1000)
 * - Invalidated tasks in REPREPARING -> role "prep" (tier 700, urgent reprepare)
 * - When speculativePrepEnabled: BACKLOG/READY tasks with speculativeAllowed=true,
 *   action deps unmet, and prep deps met -> role "prep" (tier 200, speculative)
 */
export class IssueQueue {
  static build(
    service: IssueQService,
    options: IssueQueueOptions = {},
  ): IssueQueueItem[] {
    const config = service.loadConfig();
    const calculator =
      options.calculator ??
      new PriorityCalculator({
        downstreamWeight: config.scheduler.downstreamWeight,
        waitTimeBoostPerSec: config.scheduler.waitTimeBoostPerSec,
        maxWaitTimeBoost: config.scheduler.maxWaitTimeBoost,
      });

    const checker = service.getDependencyChecker({
      requireQaForDependencies:
        options.requireQaForDependencies ??
        config.scheduler.requireQaForDependencies,
    }).prepareBatch();

    const speculativePrepEnabled =
      options.speculativePrepEnabled ?? config.scheduler.speculativePrepEnabled;

    const activeTaskIds = new Set<string>(
      service.listActiveRuns().map((r) => r.taskId),
    );
    if (options.excludeTaskIds) {
      for (const id of options.excludeTaskIds) {
        activeTaskIds.add(id);
      }
    }

    const candidates = service.listSchedulingTasks(["ACTION_READY", "READY", "REPREPARING", ...(speculativePrepEnabled ? ["BACKLOG" as const] : []),
      ...(config.workflow.autoQa ? ["QA_PENDING" as const] : []), ...(config.workflow.autoRepair ? ["QA_FAILED" as const] : [])]).filter(task => task.result?.valid !== false);
    const actionCandidates = candidates.filter((task) => task.status === "ACTION_READY" || task.status === "READY");
    const reprepareCandidates = candidates.filter((task) => task.status === "REPREPARING");
    const backlogCandidates = speculativePrepEnabled
      ? candidates.filter((task) => task.status === "BACKLOG")
      : [];

    const fanoutMap = checker.getDownstreamFanoutCounts("action");
    const nowMs = options.nowMs ?? Date.now();
    const items: Array<{ item: IssueQueueItem; createdAt: string }> = [];
    const addedTaskIds = new Set<string>();

    // 1. Coding candidates (action deps met)
    for (const task of actionCandidates) {
      if (activeTaskIds.has(task.id) || addedTaskIds.has(task.id) || task.automation?.paused) continue;
      if (!checker.areActionDependenciesMet(task.id)) continue;

      const downstreamFanout = fanoutMap.get(task.id) ?? 0;
      const breakdown = calculator.scoreTask({
        task,
        role: "coding",
        downstreamFanout,
        nowMs,
      });

      addedTaskIds.add(task.id);
      items.push({
        createdAt: task.createdAt,
        item: {
          taskId: task.id,
          title: task.title,
          status: task.status,
          role: "coding",
          basePriority: breakdown.basePriority,
          downstreamFanout: breakdown.downstreamFanout,
          waitSeconds: breakdown.waitSeconds,
          score: breakdown.score,
          reason: breakdown.reason,
        },
      });
    }

    // 2. Urgent reprepare candidates (invalidated after validation, need fresh prep)
    for (const task of reprepareCandidates) {
      if (activeTaskIds.has(task.id) || addedTaskIds.has(task.id) || task.automation?.paused) continue;
      if (!checker.checkTask(task.id, "prep").satisfied) continue;

      const downstreamFanout = fanoutMap.get(task.id) ?? 0;
      const breakdown = calculator.scoreTask({
        task,
        role: "prep",
        downstreamFanout,
        nowMs,
        roleTierOverride: 700,
      });

      addedTaskIds.add(task.id);
      items.push({
        createdAt: task.createdAt,
        item: {
          taskId: task.id,
          title: task.title,
          status: task.status,
          role: "prep",
          basePriority: breakdown.basePriority,
          downstreamFanout: breakdown.downstreamFanout,
          waitSeconds: breakdown.waitSeconds,
          score: breakdown.score,
          reason: `reprepare ${breakdown.reason}`,
        },
      });
    }

    // 3. Speculative preparation candidates (action deps unmet, prep deps met)
    if (speculativePrepEnabled) {
      const specCandidates = [...actionCandidates, ...backlogCandidates];
      for (const task of specCandidates) {
        if (activeTaskIds.has(task.id) || addedTaskIds.has(task.id) || task.automation?.paused) continue;
        if (!task.speculativeAllowed) continue;
        if (task.status !== "READY" && task.status !== "BACKLOG") continue;
        if (checker.areActionDependenciesMet(task.id)) continue;
        if (!checker.checkTask(task.id, "prep").satisfied) continue;

        const downstreamFanout = fanoutMap.get(task.id) ?? 0;
        const breakdown = calculator.scoreTask({
          task,
          role: "prep",
          downstreamFanout,
          nowMs,
        });

        addedTaskIds.add(task.id);
        items.push({
          createdAt: task.createdAt,
          item: {
            taskId: task.id,
            title: task.title,
            status: task.status,
            role: "prep",
            basePriority: breakdown.basePriority,
            downstreamFanout: breakdown.downstreamFanout,
            waitSeconds: breakdown.waitSeconds,
            score: breakdown.score,
            reason: `speculative ${breakdown.reason}`,
          },
        });
      }
    }

    for (const task of candidates) {
      if (activeTaskIds.has(task.id) || addedTaskIds.has(task.id) || !automaticTaskEligible(task, config.workflow, nowMs)) continue;
      const role = task.status === "QA_PENDING" ? "qa" : "repair";
      const breakdown = calculator.scoreTask({ task, role, downstreamFanout: fanoutMap.get(task.id) ?? 0, nowMs });
      addedTaskIds.add(task.id);
      items.push({ createdAt: task.createdAt, item: { taskId: task.id, title: task.title, status: task.status, role,
        basePriority: breakdown.basePriority, downstreamFanout: breakdown.downstreamFanout, waitSeconds: breakdown.waitSeconds,
        score: breakdown.score, reason: `automatic ${breakdown.reason}` } });
    }

    items.sort((a, b) => {
      if (b.item.score !== a.item.score) return b.item.score - a.item.score;
      if (b.item.downstreamFanout !== a.item.downstreamFanout) {
        return b.item.downstreamFanout - a.item.downstreamFanout;
      }
      if (b.item.basePriority !== a.item.basePriority) {
        return b.item.basePriority - a.item.basePriority;
      }
      if (a.createdAt !== b.createdAt) {
        return a.createdAt < b.createdAt ? -1 : 1;
      }
      return a.item.taskId < b.item.taskId ? -1 : 1;
    });

    return items.map((entry) => entry.item);
  }
}
