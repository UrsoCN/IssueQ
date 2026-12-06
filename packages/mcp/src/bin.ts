#!/usr/bin/env node
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { IssueQError, toIssueQError, type RpcMethod } from "@issueq/protocol";
import { detectWorkspaceRoot, getRunningDaemonClient } from "@issueq/runtime";
import { createIssueQMcpServer } from "./index.js";

try {
  const { values } = parseArgs({ options: {
    cwd: { type: "string" },
    "write-method": { type: "string", multiple: true },
    "events-since": { type: "string" },
  } });
  const root = await detectWorkspaceRoot(values.cwd);
  const client = await getRunningDaemonClient(root);
  if (!client) throw new IssueQError("DAEMON_UNAVAILABLE", `Start the workspace daemon first: issueq daemon start --cwd ${root}`);
  const server = createIssueQMcpServer(client, {
    writeMethods: values["write-method"] as RpcMethod[] | undefined,
    eventsSince: values["events-since"] === undefined ? undefined : Number(values["events-since"]),
  });
  server.onerror = error => { process.stderr.write(`${error.message}\n`); };
  const close = () => { void server.close(); };
  process.once("SIGINT", close); process.once("SIGTERM", close); process.stdin.once("end", close);
  await server.connect(new StdioServerTransport());
} catch (error) {
  const issue = toIssueQError(error);
  process.stderr.write(`${issue.code}: ${issue.message}\n`);
  process.exitCode = 1;
}
