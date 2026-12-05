import type { SpeculationDecision, SpeculationPolicy } from "@issueq/protocol";
import type { IssueQService } from "./service.js";

export interface SpeculativeObservation { executionMs: number; invalidated: boolean }
/** A conservative empirical estimate, not a confidence bound or a wall-time guarantee. */
export function calculateSpeculativeBudget(cap: number, policy: SpeculationPolicy, raw: readonly SpeculativeObservation[]): SpeculationDecision {
  const observations = policy.mode === "static" ? [] : raw.filter(row => Number.isFinite(row.executionMs) && row.executionMs >= 0).slice(0, policy.windowSize);
  const costs = observations.map(row => row.executionMs).sort((a, b) => a - b);
  const invalidatedSamples = observations.filter(row => row.invalidated).length;
  const medianPrepMs = costs.length ? costs[Math.floor(costs.length / 2)]! : null;
  const riskRate = costs.length ? (invalidatedSamples + 1) / (costs.length + 1) : null;
  const reason = policy.mode === "static" ? "static" : costs.length < policy.minSamples ? "insufficient_evidence" : "measured";
  const effectiveBudget = reason !== "measured" ? cap : Math.min(cap, Math.max(0, Math.floor(policy.wasteBudgetMs / (Math.max(1, medianPrepMs!) * riskRate!))));
  return { mode: policy.mode, configuredBudget: cap, effectiveBudget, samples: costs.length, invalidatedSamples, medianPrepMs, riskRate, reason };
}

/** Bounded recent durable observations; queries never write or change the static cap. */
export class SpeculationController {
  constructor(private readonly service: IssueQService) {}
  decide(cap = this.service.loadConfig().scheduler.speculativeBudget): SpeculationDecision {
    const policy = this.service.loadConfig().scheduler.speculationPolicy;
    if (policy.mode === "static") return calculateSpeculativeBudget(cap, policy, []);
    const rows = this.service.db.prepare(`SELECT id, task_id, base_snapshot_id, status FROM agent_runs
      WHERE speculative = 1 AND status IN ('COMPLETED','FAILED','CANCELLED','TIMEOUT') ORDER BY rowid DESC LIMIT ?`).all(policy.windowSize) as Array<{ id: string; task_id: string; base_snapshot_id: string | null; status: string }>;
    const observations: SpeculativeObservation[] = [];
    for (const row of rows) {
      const start = this.service.db.prepare("SELECT created_at FROM events WHERE entity_type = 'agent_run' AND entity_id = ? AND type = 'RUN_STARTED' ORDER BY seq LIMIT 1").get(row.id) as { created_at: string } | undefined;
      const end = this.service.db.prepare("SELECT seq, created_at FROM events WHERE entity_type = 'agent_run' AND entity_id = ? AND type IN ('RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','RUN_TIMEOUT') ORDER BY seq LIMIT 1").get(row.id) as { seq: number; created_at: string } | undefined;
      if (!start || !end) continue;
      const executionMs = Date.parse(end.created_at) - Date.parse(start.created_at);
      const assessment = row.status === "COMPLETED" ? this.service.db.prepare(`SELECT type FROM events WHERE entity_type = 'task' AND entity_id = ? AND seq > ?
        AND type IN ('VALIDATION_PASSED','VALIDATION_FAILED') AND json_extract(payload_json, '$.baseSnapshotId') = ? ORDER BY seq LIMIT 1`).get(row.task_id, end.seq, row.base_snapshot_id) as { type: string } | undefined : undefined;
      if (row.status === "COMPLETED" && !assessment) continue; // Unknown outcome is not a success.
      observations.push({ executionMs, invalidated: row.status !== "COMPLETED" || assessment?.type === "VALIDATION_FAILED" });
    }
    return calculateSpeculativeBudget(cap, policy, observations);
  }
  record(decision: SpeculationDecision): void {
    this.service.db.transaction(() => {
      const previous = this.service.db.prepare("SELECT payload_json FROM events WHERE type = 'SPECULATION_POLICY_DECIDED' ORDER BY seq DESC LIMIT 1").get() as { payload_json: string } | undefined;
      const payload = JSON.stringify(decision); if (previous?.payload_json === payload) return;
      this.service.events.append({ type: "SPECULATION_POLICY_DECIDED", entityType: "workflow", entityId: "speculation", payload: decision });
    }).immediate();
  }
}
