import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AdapterRegistry, DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import { createIssueQMcpServer } from "@issueq/mcp";
import { createTestScope, waitFor } from "../../../test/helpers.js";
import { ControlledAdapter } from "../../../test/controlled-adapter.js";

const scope = createTestScope();
async function fixture(options: Parameters<typeof createIssueQMcpServer>[1] = {}) {
  const repo = scope.tempDir("issueq-mcp-"); const { service } = scope.initWorkspace(repo);
  const worker = new ControlledAdapter(); const adapters = new AdapterRegistry(); adapters.register(worker);
  const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
  scope.defer(() => daemon.stop()); await daemon.start();
  const rpc = DaemonClient.forRepo(repo);
  const server = createIssueQMcpServer(rpc, options); scope.defer(() => server.close());
  const client = new Client({ name: "test", version: "1" }); scope.defer(() => client.close());
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(a); await client.connect(b);
  return { client, rpc, service, daemon, worker };
}

describe("MCP transport over the existing daemon", () => {
  it("lists actual schemas, forwards enabled writes and reports domain errors", async () => {
    const { client, service } = await fixture({ writeMethods: ["task.create"] });
    const { tools } = await client.listTools();
    expect(tools.find(tool => tool.name === "issueq_task_get")).toMatchObject({ inputSchema: { required: ["taskId"] }, annotations: { readOnlyHint: true } });
    expect(tools.find(tool => tool.name === "issueq_integration_approve")).toBeUndefined();
    const created = await client.callTool({ name: "issueq_task_create", arguments: { id: "T", title: "transport task" } });
    expect(created.isError).not.toBe(true); expect(service.getTask("T").title).toBe("transport task");
    const invalid = await client.callTool({ name: "issueq_task_get", arguments: {} });
    expect(invalid).toMatchObject({ isError: true }); expect(JSON.stringify(invalid.content)).toContain("INVALID_INPUT");
    const missing = await client.callTool({ name: "issueq_task_get", arguments: { taskId: "missing" } });
    expect(JSON.stringify(missing.content)).toContain("NOT_FOUND");
  });

  it("rejects hidden tools and closing MCP leaves the daemon reachable", async () => {
    const { client, rpc, service } = await fixture(); const seq = service.events.getLatestSeq();
    expect(await client.callTool({ name: "issueq_task_create", arguments: { title: "hidden" } })).toMatchObject({ isError: true });
    expect(service.events.getLatestSeq()).toBe(seq);
    await client.close(); expect(await rpc.call("daemon.status")).toMatchObject({ running: true });
  });

  it("does not cancel an admitted worker when the MCP client exits", async () => {
    const { client, rpc, service, worker } = await fixture({ writeMethods: ["run.spawn"] });
    service.createTask({ id: "T", title: "survive client exit" });
    const spawned = await client.callTool({ name: "issueq_run_spawn", arguments: { taskId: "T", role: "planner", createWorktree: false } });
    expect(spawned.isError).not.toBe(true);
    const [run] = await rpc.call("run.list", { taskId: "T" });
    await client.close(); expect((await rpc.call("run.status", { runId: run!.id })).status).toBe("RUNNING");
    await worker.complete("T", "planner");
    await waitFor(() => service.getRun(run!.id).status, status => status === "COMPLETED");
  });

  it("emits event pages as logging notifications without acknowledging a durable cursor", async () => {
    const { client, service, daemon } = await fixture({ eventsSince: 0 });
    const pages: Array<{ events: Array<{ entityId: string }>; lastSeq: number }> = [];
    client.setNotificationHandler(LoggingMessageNotificationSchema, notification => { pages.push(notification.params.data as typeof pages[number]); });
    await client.setLoggingLevel("info");
    service.events.setCursor("host", 0); service.createTask({ id: "NOTICE", title: "notice" });
    await waitFor(() => pages.some(page => page.events?.some(event => event.entityId === "NOTICE")), Boolean);
    expect(service.events.getCursor("host")).toBe(0);
    await client.close();
    await waitFor(() => (daemon as unknown as { eventWaiter: { size: number } }).eventWaiter.size, count => count === 0);
  });
});
