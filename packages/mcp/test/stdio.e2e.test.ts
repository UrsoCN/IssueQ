import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope(); const bin = path.resolve(import.meta.dirname, "../dist/bin.js");
describe("built MCP stdio entry", () => {
  it("serves a real MCP client with protocol-only stdout and an independent daemon", async () => {
    const repo = scope.tempDir("issueq-mcp-stdio-"); const { service } = scope.initWorkspace(repo);
    service.createTask({ id: "T", title: "stdio" });
    const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } }); scope.defer(() => daemon.stop()); await daemon.start();
    const transport = new StdioClientTransport({ command: process.execPath, args: [bin, "--cwd", repo], stderr: "pipe" }); scope.defer(() => transport.close());
    const client = new Client({ name: "stdio-test", version: "1" }); scope.defer(() => client.close());
    await client.connect(transport);
    const result = await client.callTool({ name: "issueq_task_get", arguments: { taskId: "T" } });
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining('"title":"stdio"') }]);
    await client.close(); expect((await DaemonClient.forRepo(repo).call("daemon.status")).running).toBe(true);
  });
});
