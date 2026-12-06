import fs from "node:fs";
import path from "node:path";
import { resolveIssueQPaths } from "@issueq/core";
import { getRepoRoot, isGitRepo } from "@issueq/git";
import { IssueQError } from "@issueq/protocol";
import { DaemonClient } from "./rpc.js";

export async function detectWorkspaceRoot(cwd?: string): Promise<string> {
  const directory = path.resolve(cwd ?? process.cwd());
  return await isGitRepo(directory) ? getRepoRoot(directory) : directory;
}

export async function getRunningDaemonClient(repoRoot: string, probeTimeoutMs = 1500): Promise<DaemonClient | null> {
  const client = DaemonClient.forRepo(repoRoot);
  try { await client.call("daemon.status", undefined, probeTimeoutMs); return client; }
  catch (error) {
    if (error instanceof IssueQError && error.code === "DAEMON_UNAVAILABLE") return null;
    throw error; // A reachable but incompatible peer is not permission to launch another daemon.
  }
}

export interface DaemonStartOptions {
  /** The caller supplies its launch entry point; Runtime never imports the CLI. */
  launch(repoRoot: string, signal: AbortSignal): void | Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  probeTimeoutMs?: number;
}
const launches = new Map<string, Promise<DaemonClient>>();
function positiveTiming(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647) throw new IssueQError("INVALID_INPUT", `${name} must be an integer from 1 to 2147483647`);
  return value;
}

/** Share the first caller's launch/deadline per canonical workspace. Timeout aborts
 * cooperative startup, not an already spawned daemon; later calls probe before retrying. */
export function ensureDaemonRunning(repoRoot: string, options: DaemonStartOptions): Promise<DaemonClient> {
  let root: string;
  let timeoutMs: number;
  let pollIntervalMs: number;
  let probeTimeoutMs: number;
  try {
    timeoutMs = positiveTiming(options.timeoutMs ?? 8000, "timeoutMs");
    pollIntervalMs = positiveTiming(options.pollIntervalMs ?? 80, "pollIntervalMs");
    probeTimeoutMs = positiveTiming(options.probeTimeoutMs ?? 1500, "probeTimeoutMs");
    if (typeof options.launch !== "function") throw new IssueQError("INVALID_INPUT", "launch must be a function");
    root = path.resolve(repoRoot);
    try { root = fs.realpathSync(root); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  } catch (error) { return Promise.reject(error); }
  const pending = launches.get(root);
  if (pending) return pending;
  const promise = Promise.resolve().then(async () => {
    if (!fs.existsSync(resolveIssueQPaths(root).dbPath)) throw new IssueQError("NOT_INITIALIZED", `IssueQ workspace is not initialized at ${root}. Run "issueq init" first.`, { repoRoot: root });
    const deadline = performance.now() + timeoutMs;
    const controller = new AbortController();
    const timeoutError = new IssueQError("DAEMON_UNAVAILABLE", `Failed to start IssueQ daemon for ${root} within ${timeoutMs}ms`, { repoRoot: root, timeoutMs });
    const checkDeadline = () => { if (controller.signal.aborted || performance.now() >= deadline) throw timeoutError; };
    let timer!: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(timeoutError); reject(timeoutError); }, timeoutMs);
    });
    const starting = (async () => {
      const probe = () => { checkDeadline(); return getRunningDaemonClient(root, Math.max(1, Math.floor(Math.min(probeTimeoutMs, deadline - performance.now())))); };
      const existing = await probe();
      checkDeadline();
      if (existing) return existing;
      try { await options.launch(root, controller.signal); }
      catch (error) {
        checkDeadline();
        if (error instanceof IssueQError) throw error;
        throw new IssueQError("DAEMON_UNAVAILABLE", `Failed to launch IssueQ daemon for ${root}: ${error instanceof Error ? error.message : String(error)}`);
      }
      for (;;) {
        checkDeadline();
        const client = await probe();
        checkDeadline();
        if (client) return client;
        await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(1, Math.floor(deadline - performance.now())))));
      }
    })();
    try { return await Promise.race([starting, expired]); }
    finally { clearTimeout(timer); }
  }).finally(() => { if (launches.get(root) === promise) launches.delete(root); });
  launches.set(root, promise);
  return promise;
}
