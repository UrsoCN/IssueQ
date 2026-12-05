import fs from "node:fs";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DaemonClient, terminateProcessTree } from "@issueq/runtime";
import { createTestGitRepo, createTestScope, waitFor } from "../../../test/helpers.js";

const scope = createTestScope();
const runtime = new URL("../dist/index.js", import.meta.url).href;
describe("concurrent daemon startup", () => {
  it.each([false, true])("elects one owner when a stale lock exists: %s", async stale => {
    const repo = await createTestGitRepo(scope, "issueq-singleton-"); const { service } = scope.initWorkspace(repo);
    if (stale) fs.writeFileSync(service.paths.lockPath, JSON.stringify({ pid: 99999999, instanceId: "dead" }));
    const children = [0, 1].map(() => spawn(process.execPath, ["--input-type=module", "-e", `
      import { SupervisorDaemon } from ${JSON.stringify(runtime)};
      const daemon = new SupervisorDaemon({repoRoot:${JSON.stringify(repo)},scheduler:{enabled:false}});
      process.on('message', async message => {
        if(message === 'start') { try { await daemon.start(); process.send({result:'owner',pid:process.pid}); }
          catch(error) { process.send({result:'rejected',code:error.code}); await daemon.stop(); process.exit(0); } }
        if(message === 'stop') { await daemon.stop(); process.exit(0); }
      });
      process.send({result:'ready'});
    `], { stdio: ["ignore", "ignore", "pipe", "ipc"] }));
    const messages: Array<{ result: string; pid?: number; code?: string }> = [];
    for (const child of children) {
      scope.defer(() => terminateProcessTree(child.pid!, { preferProcessGroup: false, graceMs: 100 }));
      child.on("message", message => messages.push(message as typeof messages[number]));
    }
    await waitFor(() => messages.filter(item => item.result === "ready").length, count => count === 2);
    for (const child of children) child.send("start");
    await waitFor(() => messages.filter(item => item.result !== "ready").length, count => count === 2);
    expect(messages.filter(item => item.result === "owner")).toHaveLength(1);
    expect(messages.find(item => item.result === "rejected")?.code).toBe("ALREADY_EXISTS");
    const status = await DaemonClient.forRepo(repo).call<{ pid: number }>("daemon.status");
    expect(status.pid).toBe(messages.find(item => item.result === "owner")!.pid);
    children.find(child => child.pid === status.pid)!.send("stop");
    await waitFor(() => children.every(child => child.exitCode !== null || child.signalCode !== null), Boolean);
    expect(fs.existsSync(service.paths.lockPath)).toBe(false);
  });
});
