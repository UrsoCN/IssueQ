import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDaemonRunning as ensureRuntimeDaemon, type DaemonClient } from "@issueq/runtime";
export { detectWorkspaceRoot, getRunningDaemonClient } from "@issueq/runtime";

export async function ensureDaemonRunning(repoRoot: string): Promise<DaemonClient> {
  return ensureRuntimeDaemon(repoRoot, { launch: root => new Promise<void>((resolve, reject) => {
    const binPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "bin.js");
    const child = spawn(process.execPath, [binPath, "daemon", "run", "--cwd", root], { detached: true, stdio: "ignore", cwd: root });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  }) });
}
