import fs from "node:fs";
import path from "node:path";
import { IssueQError } from "@issueq/protocol";

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return false;
      } catch { /* Process may exit while inspecting /proc. */ }
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists, we just don't have permission to signal it
    return code === "EPERM";
  }
}

export function signalProcess(
  pid: number,
  signal: NodeJS.Signals,
  preferProcessGroup = true,
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (preferProcessGroup && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        // Fall through and try signaling the direct PID in case it wasn't a group leader
      } else {
        // Ignore and fall back
      }
    }
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function linuxGroupMembers(groupId: number): number[] {
  const members: number[] = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(fields[2]) === groupId && fields[0] !== "Z" && fields[0] !== "X") members.push(Number(name));
    } catch { /* The process exited during enumeration. */ }
  }
  return members;
}

export function isProcessGroupAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") return isProcessAlive(pid);
  try { process.kill(-pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  return process.platform !== "linux" || linuxGroupMembers(pid).length > 0;
}

export async function terminateProcessTree(
  pid: number,
  options: { graceMs?: number; preferProcessGroup?: boolean } = {},
): Promise<void> {
  const graceMs = options.graceMs ?? 1500;
  const preferGroup = options.preferProcessGroup ?? true;
  const alive = () => isProcessAlive(pid) || (preferGroup && isProcessGroupAlive(pid));
  if (!alive()) return;

  signalProcess(pid, "SIGTERM", preferGroup);

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!alive()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  if (alive()) {
    signalProcess(pid, "SIGKILL", preferGroup);
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline) {
      if (!alive()) {
        return;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

export function isIssueQWorkerProcess(
  pid: number,
  runId: string,
  workspace?: string | null,
): boolean {
  if (!isProcessAlive(pid)) {
    // A journaled group can outlive its leader. Require an exact run identity before signaling it.
    if (process.platform === "linux") return linuxGroupMembers(pid).some(member => {
      try { return fs.readFileSync(`/proc/${member}/environ`, "utf8").split("\0").includes(`ISSUEQ_RUN_ID=${runId}`); }
      catch { return false; }
    });
    return false;
  }
  if (process.platform === "linux") {
    try {
      const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
      if (environ.split("\0").includes(`ISSUEQ_RUN_ID=${runId}`)) {
        return true;
      }
      if (environ.includes("ISSUEQ_RUN_ID=")) {
        return false;
      }
    } catch {
      // /proc/<pid>/environ may not be readable; fall through to cwd check
    }
    if (workspace) {
      try {
        const procCwd = fs.readlinkSync(`/proc/${pid}/cwd`);
        const expected = fs.existsSync(workspace)
          ? fs.realpathSync(workspace)
          : path.resolve(workspace);
        return procCwd === expected || procCwd.startsWith(expected + path.sep);
      } catch {
        // Unable to read cwd
      }
    }
  }
  return true;
}

export interface LockMetadata {
  pid: number;
  instanceId: string;
  startedAt: string;
  socketPath: string;
}

function readLockFile(lockPath: string): Partial<LockMetadata> | null {
  try {
    const content = fs.readFileSync(lockPath, "utf8").trim();
    if (!content) return null;
    return JSON.parse(content) as Partial<LockMetadata>;
  } catch {
    return null;
  }
}

export function acquireSingletonLock(
  lockPath: string,
  metadata: LockMetadata,
): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, JSON.stringify(metadata, null, 2) + "\n", "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }

      const existing = readLockFile(lockPath);
      if (
        existing &&
        typeof existing.pid === "number" &&
        isProcessAlive(existing.pid)
      ) {
        throw new IssueQError(
          "ALREADY_EXISTS",
          `IssueQ supervisor daemon is already running (pid=${existing.pid})`,
          {
            pid: existing.pid,
            socketPath: existing.socketPath,
            lockPath,
          },
        );
      }

      // Check if another launcher just opened the file and hasn't finished writing yet
      if (!existing) {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs < 200) {
            if (attempt < 4) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
            continue;
          }
        } catch {
          continue;
        }
      }

      // Stale lock from a crashed daemon -> clean up and retry atomic creation
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        // Ignore race if another process already removed it
      }
    }
  }

  throw new IssueQError(
    "ALREADY_EXISTS",
    `Failed to acquire IssueQ supervisor singleton lock at ${lockPath}`,
    { lockPath },
  );
}

export function releaseSingletonLock(
  lockPath: string,
  instanceId?: string,
  ownerPid: number = process.pid,
): void {
  try {
    if (!fs.existsSync(lockPath)) return;
    const existing = readLockFile(lockPath);
    const matchesOwner =
      !existing ||
      (instanceId !== undefined
        ? existing.instanceId === instanceId
        : existing.pid === undefined || existing.pid === ownerPid);
    if (matchesOwner) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Best-effort cleanup
  }
}
