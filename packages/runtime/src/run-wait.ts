import { IssueQService, isTerminalAgentRunStatus } from "@issueq/core";
import { IssueQError, RunWaitInputSchema, type AgentRunRecord, type RunWaitInput } from "@issueq/protocol";
import { getRunningDaemonClient } from "./daemon-discovery.js";
import type { DaemonClient } from "./rpc.js";

/** Read-only local waiting: never starts a daemon, claims work, or advances cursors. */
export async function waitForRun(repoRoot: string, rawInput: Partial<RunWaitInput> & Pick<RunWaitInput, "runId">): Promise<AgentRunRecord> {
  const input = RunWaitInputSchema.parse(rawInput);
  const deadline = input.timeoutMs === undefined ? Infinity : performance.now() + input.timeoutMs;
  const service = IssueQService.open(repoRoot, { readonly: true });
  try {
    // Sample seq before state so a completion between these reads is either observed
    // directly or returned by the next event query, never stranded behind our cursor.
    let since = service.events.getLatestSeq();
    let record = service.getRun(input.runId);
    let client: DaemonClient | null = null;
    let nextProbe = 0;
    const remaining = () => deadline - performance.now();
    while (!isTerminalAgentRunStatus(record.status)) {
      if (remaining() <= 0) throw new IssueQError("TIMEOUT", `Timed out after ${input.timeoutMs}ms waiting for run ${input.runId} (status=${record.status})`, { runId: input.runId, status: record.status });
      if (!client && performance.now() >= nextProbe) {
        client = await getRunningDaemonClient(repoRoot, Math.max(1, Math.ceil(Math.min(1500, remaining()))));
        nextProbe = performance.now() + input.pollIntervalMs;
      }
      if (client && remaining() > 0) {
        try {
          const result = await client.call("event.wait", {
            since, entityType: "agent_run", entityId: input.runId,
            types: ["RUN_COMPLETED", "RUN_FAILED", "RUN_CANCELLED", "RUN_TIMEOUT"],
            timeoutMs: Math.max(0, Math.floor(Math.min(30_000, remaining()))),
          }, Number.isFinite(deadline) ? Math.max(1, Math.ceil(remaining())) : undefined);
          since = result.lastSeq;
        } catch (error) {
          if (!(error instanceof IssueQError) || error.code !== "DAEMON_UNAVAILABLE") throw error;
          client = null; nextProbe = performance.now() + input.pollIntervalMs;
        }
      } else if (!client) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(input.pollIntervalMs, remaining()))));
      }
      record = service.getRun(input.runId);
    }
    return record;
  } finally { service.close(); }
}
