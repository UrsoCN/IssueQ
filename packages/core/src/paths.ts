import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_UNIX_SOCKET_PATH_BYTES = 96;

export interface IssueQPaths {
  repoRoot: string;
  stateDir: string;
  configPath: string;
  dbPath: string;
  lockPath: string;
  pidPath: string;
  socketPath: string;
  worktreesDir: string;
  artifactsDir: string;
  logsDir: string;
}

export interface PidFileMetadata {
  pid: number;
  startedAt: string;
  socketPath: string;
}

export function resolveIssueQPaths(repoRoot: string): IssueQPaths {
  const resolvedRoot = path.resolve(repoRoot);
  const stateDir = path.join(resolvedRoot, ".issueq");
  const defaultSocketPath = path.join(stateDir, "supervisor.sock");

  let socketPath = defaultSocketPath;
  if (Buffer.byteLength(defaultSocketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
    const hash = crypto
      .createHash("sha256")
      .update(resolvedRoot)
      .digest("hex")
      .slice(0, 12);
    socketPath = path.join(os.tmpdir(), `issueq-${hash}.sock`);
  }

  return {
    repoRoot: resolvedRoot,
    stateDir,
    configPath: path.join(stateDir, "config.json"),
    dbPath: path.join(stateDir, "issueq.db"),
    lockPath: path.join(stateDir, "supervisor.lock"),
    pidPath: path.join(stateDir, "supervisor.pid"),
    socketPath,
    worktreesDir: path.join(stateDir, "worktrees"),
    artifactsDir: path.join(stateDir, "artifacts"),
    logsDir: path.join(stateDir, "logs"),
  };
}

export function readPidMetadata(pidPath: string): PidFileMetadata | null {
  try {
    if (!fs.existsSync(pidPath)) return null;
    const raw = fs.readFileSync(pidPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PidFileMetadata>;
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.socketPath === "string" &&
      parsed.socketPath.length > 0
    ) {
      return {
        pid: parsed.pid,
        startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
        socketPath: parsed.socketPath,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveActiveSocketPath(repoRoot: string): string {
  const paths = resolveIssueQPaths(repoRoot);
  const meta = readPidMetadata(paths.pidPath);
  if (meta?.socketPath) {
    return meta.socketPath;
  }
  return paths.socketPath;
}
