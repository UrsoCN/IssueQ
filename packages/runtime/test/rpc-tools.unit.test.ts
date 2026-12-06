import { describe, expect, it, vi } from "vitest";
import { DaemonClient, createRpcTools, callRpcTool } from "@issueq/runtime";
import { RPC_METHODS, IssueQError } from "@issueq/protocol";

describe("shared RPC tool transport", () => {
  it("exposes reads by default and only explicitly enabled writes", () => {
    const tools = createRpcTools();
    expect(tools.map(tool => tool.method)).toEqual(Object.keys(RPC_METHODS).filter(method => RPC_METHODS[method as keyof typeof RPC_METHODS].readonly));
    expect(tools.find(tool => tool.method === "event.read")).toBeUndefined();
    expect(createRpcTools(["task.create"]).filter(tool => !tool.readonly).map(tool => tool.method)).toEqual(["task.create"]);
    expect(() => createRpcTools(["typo" as never])).toThrowError(/Unknown RPC/);
  });

  it("exports concrete input schemas including required fields, defaults and bounds", () => {
    const tools = createRpcTools(["task.create"]);
    expect(tools.find(tool => tool.method === "task.get")?.inputSchema).toMatchObject({ type: "object", required: ["taskId"], properties: { taskId: { type: "string", minLength: 1 } } });
    expect(tools.find(tool => tool.method === "event.wait")?.inputSchema).toMatchObject({ properties: { timeoutMs: { maximum: 30000, default: 30000 } } });
  });

  it("rejects hidden names and invalid input before dispatch and retains domain errors", async () => {
    const client = new DaemonClient("unused");
    const wire = vi.spyOn(client, "callRaw").mockRejectedValue(new IssueQError("NOT_FOUND", "missing"));
    await expect(callRpcTool(client, createRpcTools(), "issueq_task_create", { title: "x" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(callRpcTool(client, createRpcTools(), "issueq_task_get", {})).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(wire).not.toHaveBeenCalled();
    await expect(callRpcTool(client, createRpcTools(), "issueq_task_get", { taskId: "missing" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
