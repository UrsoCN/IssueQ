import type { Context } from "@deepseek-ai/cordis";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { RpcMethod } from "@issueq/protocol";
import { DaemonClient, detectWorkspaceRoot, createRpcTools, callRpcTool } from "@issueq/runtime";

export const name = "issueq";
export const inject = ["tools"];
export interface Config { cwd?: string; writeMethods?: readonly RpcMethod[] }

/** Cordis owns registration lifetime; the external Supervisor owns all execution. */
export function apply(ctx: Context, config: Config = {}): () => void {
  const tools = createRpcTools(config.writeMethods);
  let client: Promise<DaemonClient> | undefined;
  const disposers = tools.map(tool => ctx.tools.register({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as ToolDefinition["parameters"],
    output: { schema: {}, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
    isConcurrencySafe: () => tool.readonly,
    async execute(input, exec) {
      exec.signal.throwIfAborted();
      client ??= detectWorkspaceRoot(config.cwd).then(root => DaemonClient.forRepo(root));
      const connection = await client;
      exec.signal.throwIfAborted();
      return callRpcTool(connection, tools, tool.name, input);
    },
  }));
  const dispose = () => { for (const unregister of disposers.splice(0).reverse()) unregister(); };
  return dispose;
}
