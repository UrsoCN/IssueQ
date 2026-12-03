import path from "node:path";

export interface IssueQPaths {
  repoRoot: string;
  stateDir: string;
  configPath: string;
  dbPath: string;
  pidPath: string;
  socketPath: string;
  worktreesDir: string;
  artifactsDir: string;
  logsDir: string;
}

export function resolveIssueQPaths(repoRoot: string): IssueQPaths {
  const resolvedRoot = path.resolve(repoRoot);
  const stateDir = path.join(resolvedRoot, ".issueq");
  return {
    repoRoot: resolvedRoot,
    stateDir,
    configPath: path.join(stateDir, "config.json"),
    dbPath: path.join(stateDir, "issueq.db"),
    pidPath: path.join(stateDir, "supervisor.pid"),
    socketPath: path.join(stateDir, "supervisor.sock"),
    worktreesDir: path.join(stateDir, "worktrees"),
    artifactsDir: path.join(stateDir, "artifacts"),
    logsDir: path.join(stateDir, "logs"),
  };
}
