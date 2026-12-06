import { Context } from "@deepseek-ai/cordis";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { describe, expect, it } from "vitest";
import * as plugin from "@issueq/dsh-plugin";
import { DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import { createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
describe("DSH Cordis plugin", () => {
  it("registers real host tools with shared schemas and unregisters on disposal", async () => {
    const repo = scope.tempDir("issueq-dsh-"); const { service } = scope.initWorkspace(repo);
    const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => daemon.stop()); await daemon.start();
    const ctx = new Context(); scope.defer(() => ctx.fiber.dispose());
    // ToolsService only needs this prompt contribution seam at registration time.
    ctx.provide("systemPrompt", { tools: () => () => {} } as never);
    const tools = new ToolsService(ctx);
    const fiber = ctx.plugin(plugin, { cwd: repo, writeMethods: ["task.create"] });
    await fiber;
    const definitions = tools.definitions();
    const create = definitions.find(tool => tool.name === "issueq_task_create")!;
    expect(definitions.find(tool => tool.name === "issueq_integration_approve")).toBeUndefined();
    expect(definitions.find(tool => tool.name === "issueq_task_get")?.parameters).toMatchObject({ required: ["taskId"] });
    const exec = { signal: new AbortController().signal } as Parameters<typeof create.execute>[1];
    await create.execute({ id: "T", title: "dsh task" }, exec);
    expect(service.getTask("T").title).toBe("dsh task");
    await expect(create.execute({}, exec)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const controller = new AbortController(); controller.abort();
    await expect(create.execute({ title: "cancelled" }, { signal: controller.signal } as typeof exec)).rejects.toThrow();
    await fiber.dispose(); expect(tools.definitions()).toEqual([]);
    expect(await DaemonClient.forRepo(repo).call("daemon.status")).toMatchObject({ running: true });
  });
});
