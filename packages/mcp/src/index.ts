import fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { toIssueQError, parseRpcInput, type RpcMethod } from "@issueq/protocol";
import { createRpcTools, callRpcTool, type DaemonClient } from "@issueq/runtime";

export interface McpOptions {
  writeMethods?: readonly RpcMethod[];
  /** Opt-in notifications; reconnect with the last sequence read by the host. */
  eventsSince?: number;
}

export function createIssueQMcpServer(client: DaemonClient, options: McpOptions = {}): Server {
  const tools = createRpcTools(options.writeMethods);
  if (options.eventsSince !== undefined) parseRpcInput("event.wait", { since: options.eventsSince });
  const { version = "0.5" } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
  const server = new Server({ name: "issueq", version }, { capabilities: { tools: {}, logging: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.map(tool => ({
    name: tool.name, description: tool.description,
    inputSchema: tool.inputSchema as { type: "object" },
    annotations: { readOnlyHint: tool.readonly, destructiveHint: !tool.readonly, openWorldHint: false },
  })) }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      const result = await callRpcTool(client, tools, request.params.name, request.params.arguments ?? {});
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      const issue = toIssueQError(error);
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ code: issue.code, message: issue.message, details: issue.details }) }] };
    }
  });

  // Notifications are hints. No durable cursor is advanced or worker cancelled.
  let closed = false;
  server.onclose = () => { closed = true; };
  if (options.eventsSince !== undefined) {
    let since = options.eventsSince;
    let started = false;
    server.oninitialized = () => {
      if (started || closed) return;
      started = true;
      void (async () => {
        while (!closed) {
          const page = await client.call("event.wait", { since, timeoutMs: 1000 });
          if (closed) return;
          if (page.events.length) await server.sendLoggingMessage({ level: "info", logger: "issueq.events", data: page });
          since = page.lastSeq;
        }
      })().catch(error => { if (!closed) server.onerror?.(toIssueQError(error)); });
    };
  }
  return server;
}
