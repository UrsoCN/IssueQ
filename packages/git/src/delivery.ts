import { IntegrationTargetRefSchema, IssueQError } from "@issueq/protocol";
import { resolveRef, runGit } from "./git.js";

export async function checkedOutTargetPaths(repoRoot: string, targetRef: string): Promise<string[]> {
  const { stdout } = await runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  const paths: string[] = []; let worktreePath = "";
  for (const field of stdout.split("\0")) {
    if (field.startsWith("worktree ")) worktreePath = field.slice(9);
    if (field === `branch ${targetRef}` && worktreePath) paths.push(worktreePath);
    if (!field) worktreePath = "";
  }
  return paths;
}

export async function assertDeliveryWorkspace(repoRoot: string, targetRef: string): Promise<void> {
  IntegrationTargetRefSchema.parse(targetRef);
  // The engine's untracked local state is excluded, but no user source file is ignored here.
  const { stdout } = await runGit(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all", "--", ".", ":(exclude,top).issueq"]);
  if (stdout) throw new IssueQError("GIT_ERROR", "Integration requires a clean main worktree; preserve or commit user changes first");
  const paths = await checkedOutTargetPaths(repoRoot, targetRef);
  if (paths.length) throw new IssueQError("GIT_ERROR", "Integration target is checked out; use an un-checked-out integration branch", { checkoutPaths: paths });
  let symbolic = false;
  try { await runGit(repoRoot, ["symbolic-ref", "-q", targetRef]); symbolic = true; } catch { /* Direct / absent refs are expected. */ }
  if (symbolic) throw new IssueQError("GIT_ERROR", "Integration target must not be a symbolic ref");
}

/** A receipt is created in the same Git transaction as the CAS update: equal target alone is not proof. */
export async function deliverRefWithReceipt(repoRoot: string, input: {
  targetRef: string; receiptRef: string; expectedTargetCommit: string | null; candidateCommit: string;
}): Promise<void> {
  IntegrationTargetRefSchema.parse(input.targetRef);
  if (!/^refs\/issueq\/deliveries\/[A-Za-z0-9_-]+$/.test(input.receiptRef) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.candidateCommit) ||
      (input.expectedTargetCommit !== null && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.expectedTargetCommit))) {
    throw new IssueQError("INVALID_INPUT", "Delivery requires exact object IDs and an engine receipt ref");
  }
  const receipt = await resolveRef(repoRoot, input.receiptRef);
  if (receipt) {
    if (receipt !== input.candidateCommit) throw new IssueQError("GIT_ERROR", "Delivery receipt belongs to a different candidate");
    return;
  }
  await assertDeliveryWorkspace(repoRoot, input.targetRef);
  await runGit(repoRoot, ["update-ref", "--no-deref", "--stdin", "-m", "IssueQ approved integration"], {
    input: `start\nupdate ${input.targetRef} ${input.candidateCommit} ${input.expectedTargetCommit ?? "0".repeat(input.candidateCommit.length)}\ncreate ${input.receiptRef} ${input.candidateCommit}\nprepare\ncommit\n`,
  });
}
