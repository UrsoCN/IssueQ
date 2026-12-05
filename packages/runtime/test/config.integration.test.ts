import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { DaemonClient, SupervisorDaemon } from "@issueq/runtime";
import { createTestGitRepo, createTestScope } from "../../../test/helpers.js";

const scope = createTestScope();
describe("Runtime configuration visibility", () => {
  it("reloads quotas while exposing restart-required settings", async () => {
    const repo = await createTestGitRepo(scope, "issueq-config-runtime-");
    const { service } = scope.initWorkspace(repo);
    const daemon = new SupervisorDaemon({ repoRoot: repo, scheduler: { enabled: false } });
    scope.defer(() => daemon.stop()); await daemon.start();
    const client = DaemonClient.forRepo(repo);
    const config = service.loadConfig();
    fs.writeFileSync(service.paths.configPath, JSON.stringify({ ...config, defaultAdapter: "shell", concurrency: { ...config.concurrency, coding: 0 } }));
    const shown = await client.call("config.show");
    expect(shown).toMatchObject({ effective: { defaultAdapter: "mock", concurrency: { coding: 0 } }, configured: { defaultAdapter: "shell" }, restartRequired: true });
    service.createTask({ id: "A", title: "A" });
    await expect(client.call("run.spawn", { taskId: "A" })).rejects.toMatchObject({ code: "RESOURCE_LIMIT" });
    fs.writeFileSync(service.paths.configPath, '{"maxWorktrees":-1}');
    await expect(client.call("config.validate")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
