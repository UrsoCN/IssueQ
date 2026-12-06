#!/usr/bin/env node
// After the host successfully injects additionalContext, reuse lastSeq next time.
import { parseArgs } from "node:util";
import { detectWorkspaceRoot, getRunningDaemonClient } from "../../packages/runtime/dist/index.js";

try {
  const { values } = parseArgs({ options: { cwd: { type: "string" }, since: { type: "string", default: "0" } } });
  const root = await detectWorkspaceRoot(values.cwd);
  const client = await getRunningDaemonClient(root);
  if (!client) throw new Error("IssueQ daemon is unavailable");
  const page = await client.call("event.wait", {
    since: Number(values.since), types: ["QA_FAILED", "INTEGRATION_VALIDATED"], timeoutMs: 0,
  });
  const notices = [];
  for (const event of page.events) {
    if (event.type === "QA_FAILED") notices.push(`QA_FAILED: task ${event.payload.taskId ?? event.entityId}. Review the QA report before deciding the next action.`);
    else {
      const integration = await client.call("integration.get", { integrationId: event.entityId });
      if (integration.status === "WAITING_APPROVAL") notices.push(`WAITING_APPROVAL: integration ${integration.id}, task ${integration.taskId}. Review the candidate and validation before requesting explicit approval.`);
    }
  }
  process.stdout.write(`${JSON.stringify({ lastSeq: page.lastSeq, additionalContext: notices.join("\n") })}\n`);
} catch (error) {
  process.stderr.write(`IssueQ hook: ${error.message}\n`);
  process.exitCode = 1;
}
