import { spawn, type ChildProcess } from "node:child_process";
import type { AgentRequest } from "./adapter.js";
import { createStdoutTail } from "./stdout-tail.js";

/**
 * The wrapper owns the process group and IPC liveness. No command executes before
 * Supervisor durably records the wrapper PID and Task state, then calls activate.
 * PID / exit evidence contains no instructions, argv, credentials or full env.
 */
const BOOTSTRAP = String.raw`
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const createStdoutTail = ${createStdoutTail.toString()};
const env = process.env;
let child;
let stopping = false;
const journal = { pid: process.pid, runId: env.ISSUEQ_RUN_ID, workspace: process.cwd(),
  supervisorPid: Number(env.ISSUEQ_SUPERVISOR_PID), instanceId: env.ISSUEQ_SUPERVISOR_INSTANCE, phase: "waiting" };
const persist = () => {
  const tmp = env.ISSUEQ_WORKER_JOURNAL + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(journal) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, env.ISSUEQ_WORKER_JOURNAL);
};
const ownerAlive = () => {
  try {
    if (!process.connected) return false;
    process.kill(journal.supervisorPid, 0);
    const lock = JSON.parse(fs.readFileSync(env.ISSUEQ_SUPERVISOR_LOCK, "utf8"));
    return lock.pid === journal.supervisorPid && lock.instanceId === journal.instanceId;
  } catch { return false; }
};
const stop = () => {
  if (stopping) return;
  stopping = true;
  journal.interrupted = true;
  try { persist(); } catch {}
  if (process.platform === "win32") { child?.kill("SIGKILL"); process.exit(125); }
  try { process.kill(-process.pid, "SIGTERM"); } catch {}
  setTimeout(() => { try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(125); } }, 200);
};
process.on("SIGTERM", stop);
process.on("disconnect", stop);
if (!ownerAlive()) process.exit(125);
persist();
process.send({ type: "ready" });
setInterval(() => { if (!ownerAlive()) stop(); }, 250).unref();
process.once("message", (message) => {
  if (stopping || !ownerAlive() || message.type !== "execute") { stop(); return; }
  journal.phase = "running";
  persist();
  const durableStdout = env.ISSUEQ_DURABLE_STDOUT === "1";
  const stdoutPath = env.ISSUEQ_WORKER_JOURNAL + ".stdout";
  const stdoutTail = createStdoutTail(new StringDecoder("utf8"));
  const persistStdout = () => {
    fs.writeFileSync(stdoutPath + ".tmp", stdoutTail.bytes(), { mode: 0o600 });
    fs.renameSync(stdoutPath + ".tmp", stdoutPath);
  };
  if (durableStdout) fs.writeFileSync(stdoutPath, "", { mode: 0o600 });
  child = spawn(message.command, message.args, { stdio: ["inherit", durableStdout ? "pipe" : "inherit", "inherit"], shell: false });
  child.stdout?.on("data", (chunk) => {
    stdoutTail.append(chunk);
    persistStdout();
    if (!process.stdout.write(chunk)) child.stdout.pause();
  });
  process.stdout.on("drain", () => child.stdout?.resume());
  child.on("error", (error) => {
    process.stderr.write(error.message + "\n");
    journal.phase = "exited"; journal.exitCode = 1; persist(); process.exit(1);
  });
  child.on("close", (code, signal) => {
    if (stopping) return; // Keep the wrapper alive until group-wide SIGKILL escalation.
    if (durableStdout) { stdoutTail.end(); persistStdout(); }
    journal.phase = "exited"; journal.exitCode = code ?? 128; journal.signal = signal;
    persist();
    process.stdout.write("", () => process.exit(journal.exitCode));
  });
});
`;

export function spawnManagedWorker(
  req: AgentRequest,
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stdin: "pipe" | "ignore",
): { child: ChildProcess; activate?: (beforeExecute?: () => void | Promise<void>) => Promise<void> } {
  if (!req.env?.["ISSUEQ_SUPERVISOR_INSTANCE"]) {
    return { child: spawn(command, args, { cwd: req.workspace, env, detached: process.platform !== "win32", shell: false, stdio: [stdin, "pipe", "pipe"] }) };
  }
  const child = spawn(process.execPath, ["-e", BOOTSTRAP], {
    cwd: req.workspace, env, detached: process.platform !== "win32", stdio: [stdin, "pipe", "pipe", "ipc"],
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.once("message", () => resolve());
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Worker bootstrap exited before activation")));
  });
  // Startup may fail before activate is called. Avoid an unhandled rejected readiness promise.
  void ready.catch(() => {});
  let activated = false;
  return {
    child,
    activate: async (beforeExecute) => {
      if (activated) return;
      await ready;
      await beforeExecute?.();
      await new Promise<void>((resolve, reject) => child.send({ type: "execute", command, args }, (error) => error ? reject(error) : resolve()));
      activated = true;
    },
  };
}
