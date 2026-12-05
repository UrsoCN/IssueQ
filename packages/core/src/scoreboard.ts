import type {
  AgentRole,
  AgentRunRecord,
  ResourceScoreboardSnapshot,
  RoleSlotSnapshot,
} from "@issueq/protocol";

export const ALL_AGENT_ROLES: readonly AgentRole[] = [
  "planner",
  "prep",
  "coding",
  "qa",
  "repair",
  "integrator",
];

export type RoleConcurrencyLimits = Record<AgentRole, number>;

export interface ScoreboardLimits {
  concurrency: Partial<RoleConcurrencyLimits>;
  maxWorktrees: number;
  speculativeBudget?: number;
}

export interface SlotReservation {
  key: string;
  role: AgentRole;
  usesWorktree: boolean;
  speculative?: boolean;
}

export interface ScheduleEligibility {
  allowed: boolean;
  reason?: string;
}

const DEFAULT_ROLE_LIMITS: RoleConcurrencyLimits = {
  planner: 2,
  prep: 3,
  coding: 4,
  qa: 3,
  repair: 2,
  integrator: 1,
};

export class ResourceScoreboard {
  private roleLimits: RoleConcurrencyLimits;
  private maxWorktrees: number;
  private speculativeBudget: number;
  private readonly reservations = new Map<string, SlotReservation>();
  private externalWorktrees = 0;
  private retainedWorktrees = 0;

  constructor(limits: ScoreboardLimits) {
    this.roleLimits = {
      ...DEFAULT_ROLE_LIMITS,
      ...limits.concurrency,
    };
    this.maxWorktrees = Math.max(0, limits.maxWorktrees);
    this.speculativeBudget =
      typeof limits.speculativeBudget === "number"
        ? Math.max(0, limits.speculativeBudget)
        : this.roleLimits.prep;
  }

  updateLimits(limits: Partial<ScoreboardLimits>): void {
    if (limits.concurrency) {
      this.roleLimits = {
        ...this.roleLimits,
        ...limits.concurrency,
      };
    }
    if (typeof limits.maxWorktrees === "number") {
      this.maxWorktrees = Math.max(0, limits.maxWorktrees);
    }
    if (typeof limits.speculativeBudget === "number") {
      this.speculativeBudget = Math.max(0, limits.speculativeBudget);
    }
  }

  setExternalWorktreeCount(count: number): void {
    this.externalWorktrees = Math.max(0, count);
  }

  setRetainedWorktreeCount(count: number): void { this.retainedWorktrees = Math.max(0, count); }

  getRoleLimit(role: AgentRole): number {
    return Math.max(0, this.roleLimits[role] ?? 1);
  }

  getActiveCountForRole(role: AgentRole): number {
    let count = 0;
    for (const entry of this.reservations.values()) {
      if (entry.role === role) count += 1;
    }
    return count;
  }

  getActiveWorktreeCount(): number {
    let tracked = 0;
    for (const entry of this.reservations.values()) {
      if (entry.usesWorktree) tracked += 1;
    }
    return Math.max(tracked, this.externalWorktrees) + this.retainedWorktrees;
  }

  availableSlots(role: AgentRole): number {
    return Math.max(0, this.getRoleLimit(role) - this.getActiveCountForRole(role));
  }

  availableWorktrees(): number {
    return Math.max(0, this.maxWorktrees - this.getActiveWorktreeCount());
  }

  getActiveSpeculativeCount(): number {
    let count = 0;
    for (const entry of this.reservations.values()) {
      if (entry.speculative) count += 1;
    }
    return count;
  }

  canSchedule(
    role: AgentRole,
    needsWorktree = true,
    options: { speculative?: boolean } = {},
  ): ScheduleEligibility {
    const roleLimit = this.getRoleLimit(role);
    const roleActive = this.getActiveCountForRole(role);
    if (roleActive >= roleLimit) {
      return {
        allowed: false,
        reason: `role_limit_reached:${role} (${roleActive}/${roleLimit})`,
      };
    }

    if (options.speculative) {
      const specActive = this.getActiveSpeculativeCount();
      if (specActive >= this.speculativeBudget) {
        return {
          allowed: false,
          reason: `speculative_budget_reached (${specActive}/${this.speculativeBudget})`,
        };
      }
    }

    if (needsWorktree) {
      const wtActive = this.getActiveWorktreeCount();
      if (wtActive >= this.maxWorktrees) {
        return {
          allowed: false,
          reason: `worktree_limit_reached (${wtActive}/${this.maxWorktrees})`,
        };
      }
    }

    return { allowed: true };
  }

  acquire(
    key: string,
    role: AgentRole,
    usesWorktree = true,
    options: { enforceLimits?: boolean; speculative?: boolean } = {},
  ): boolean {
    if (this.reservations.has(key)) {
      return true;
    }
    if (options.enforceLimits !== false) {
      const check = this.canSchedule(role, usesWorktree, {
        speculative: options.speculative,
      });
      if (!check.allowed) {
        return false;
      }
    }
    this.reservations.set(key, {
      key,
      role,
      usesWorktree,
      speculative: options.speculative ?? false,
    });
    return true;
  }

  /**
   * Re-keys a reservation (e.g. from temporary task reservation token to actual runId)
   * and updates whether a worktree was actually created.
   */
  rekey(oldKey: string, newKey: string, usesWorktree?: boolean): void {
    const existing = this.reservations.get(oldKey);
    if (!existing) return;
    this.reservations.delete(oldKey);
    this.reservations.set(newKey, {
      key: newKey,
      role: existing.role,
      usesWorktree:
        usesWorktree !== undefined ? usesWorktree : existing.usesWorktree,
      speculative: existing.speculative,
    });
  }

  release(key: string): boolean {
    return this.reservations.delete(key);
  }

  has(key: string): boolean {
    return this.reservations.has(key);
  }

  clear(): void {
    this.reservations.clear();
  }

  /**
   * Reconstructs scoreboard occupancy from persisted active AgentRun rows.
   */
  syncFromActiveRuns(
    activeRuns: readonly AgentRunRecord[],
    repoRoot?: string,
  ): void {
    this.reservations.clear();
    for (const run of activeRuns) {
      const usesWorktree = Boolean(
        run.worktreePath && (!repoRoot || run.worktreePath !== repoRoot),
      );
      this.reservations.set(run.id, {
        key: run.id,
        role: run.role,
        usesWorktree,
        speculative: run.speculative,
      });
    }
  }

  getSnapshot(): ResourceScoreboardSnapshot {
    const roles = {} as Record<AgentRole, RoleSlotSnapshot>;
    const backpressureReasons: string[] = [];

    for (const role of ALL_AGENT_ROLES) {
      const active = this.getActiveCountForRole(role);
      const limit = this.getRoleLimit(role);
      const available = Math.max(0, limit - active);
      roles[role] = { role, active, limit, available };
      if (limit > 0 && active >= limit) {
        backpressureReasons.push(`role_limit_reached:${role} (${active}/${limit})`);
      }
    }

    const activeWorktrees = this.getActiveWorktreeCount();
    const availableWorktrees = Math.max(0, this.maxWorktrees - activeWorktrees);
    if (this.maxWorktrees > 0 && activeWorktrees >= this.maxWorktrees) {
      backpressureReasons.push(
        `worktree_limit_reached (${activeWorktrees}/${this.maxWorktrees})`,
      );
    }

    return {
      roles,
      worktrees: {
        active: activeWorktrees - this.retainedWorktrees,
        retained: this.retainedWorktrees,
        limit: this.maxWorktrees,
        available: availableWorktrees,
      },
      totalActiveRuns: this.reservations.size,
      backpressured: backpressureReasons.length > 0,
      backpressureReasons,
    };
  }
}
