import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AdapterRegistry, DaemonClient, MockAdapter, ShellAdapter, SupervisorDaemon } from "@issueq/runtime";
import { runGit } from "@issueq/git";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
async function fixture() {
  const repo = await createTestGitRepo(scope, "issueq-action-artifacts-", { "runtime.txt": "old" });
  const { service } = scope.initWorkspace(repo);
  service.createTask({ id: "A", title: "A" });
  const adapters = new AdapterRegistry();
  adapters.register(new ShellAdapter());
  adapters.register(new MockAdapter({ prepManifestForTask: (req) => {
    fs.writeFileSync(path.join(req.workspace, "plan.md"), "implement the plan");
    return { artifacts: [{ kind: "plan", contentPath: "plan.md" }],
      read_set: [{ resourceUri: "runtime.txt", readPolicy: "deferred" }], assumptions: ["refresh runtime first"] };
  } }));
  const daemon = new SupervisorDaemon({ repoRoot: repo, adapters, scheduler: { enabled: false } });
  scope.defer(() => daemon.stop()); await daemon.start();
  const client = DaemonClient.forRepo(repo);
  const prep = await client.call("task.prepare", { taskId: "A" });
  await waitFor(() => service.getTask("A"), (task) => task.status === "ACTION_READY");
  expect(prep.worktreePath).not.toBeNull();
  await waitFor(() => fs.existsSync(prep.worktreePath!), (exists) => !exists);
  return { repo, service, client };
}
describe("Action preparation handoff", () => {
  it("consumes an archived plan and refreshed deferred content after Prep cleanup", async () => {
    const { repo, service, client } = await fixture();
    fs.writeFileSync(path.join(repo, "runtime.txt"), "current");
    await runGit(repo, ["add", "runtime.txt"]); await runGit(repo, ["commit", "-m", "refresh runtime"]);
    const program = `const fs=require("fs"); const m=JSON.parse(fs.readFileSync(process.env.ISSUEQ_ACTION_INPUT_PATH,"utf8"));
      fs.writeFileSync("result.txt", [fs.readFileSync(m.artifacts[0].contentPath,"utf8"),fs.readFileSync(m.deferredResources[0].contentPath,"utf8"),m.assumptions[0]].join("|"));`;
    await client.call("run.spawn", { taskId: "A", adapter: "shell", instructions: `node -e '${program}'; git add result.txt; git commit -m result` });
    const task = await waitFor(() => service.getTask("A"), (t) => t.status === "QA_PENDING");
    expect((await runGit(repo, ["show", `${task.headCommit}:result.txt`])).stdout).toBe("implement the plan|current|refresh runtime first");
  });
  it.each(["missing", "replaced"])("rejects a %s archived artifact before starting Action", async (mode) => {
    const { service, client } = await fixture();
    const artifact = service.listArtifacts({ taskId: "A" })[0]!;
    if (mode === "missing") fs.unlinkSync(artifact.contentPath); else fs.writeFileSync(artifact.contentPath, "wrong plan");
    const start = vi.spyOn(ShellAdapter.prototype, "start");
    try {
      await expect(client.call("run.spawn", { taskId: "A", adapter: "shell", instructions: "true" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(start).not.toHaveBeenCalled();
      expect(service.getTask("A").status).toBe("ACTION_READY");
    } finally { start.mockRestore(); }
  });
});
