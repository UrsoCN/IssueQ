import { RPC_METHODS, isRpcMethod, rpcInputJsonSchema, IssueQError, type RpcMethod } from "@issueq/protocol";
import type { DaemonClient } from "./rpc.js";

/** Transport metadata only; write methods must be explicitly enabled by the host. */
export function createRpcTools(writeMethods: readonly RpcMethod[] = []) {
  for (const method of writeMethods) {
    if (!isRpcMethod(method)) throw new IssueQError("INVALID_INPUT", `Unknown RPC method: ${method}`);
  }
  const writes = new Set(writeMethods);
  return (Object.keys(RPC_METHODS) as RpcMethod[])
    .filter(method => RPC_METHODS[method].readonly || writes.has(method))
    .map(method => ({
      name: `issueq_${method.replaceAll(".", "_")}`,
      method,
      readonly: RPC_METHODS[method].readonly,
      description: `IssueQ ${method}. ${RPC_METHODS[method].readonly ? "Read-only query." : "Changes workspace state; requires user authorization for this action."}`,
      inputSchema: rpcInputJsonSchema(method),
    }));
}

export type RpcTool = ReturnType<typeof createRpcTools>[number];

/** Only registered tools may dispatch; the typed Client validates input and output. */
export async function callRpcTool(client: DaemonClient, tools: readonly RpcTool[], name: string, input: unknown): Promise<unknown> {
  const tool = tools.find(candidate => candidate.name === name);
  if (!tool) throw new IssueQError("INVALID_INPUT", `Unknown or disabled IssueQ tool: ${name}`);
  // The name comes from the catalog. Input remains unknown until Client.call parses it.
  return client.call(tool.method, input as never);
}
