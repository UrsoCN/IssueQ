---
name: issueq-worker
description: Execute a single IssueQ coding task inside its isolated Git worktree and report completion without touching the main branch.
---

# IssueQ Coding Worker Skill

You are executing a single assigned task inside an isolated Git Worktree managed by IssueQ.

## Workflow
1. Read task details and acceptance criteria:
   ```bash
   issueq task get <taskId> --json
   ```
2. When `$ISSUEQ_ACTION_INPUT_PATH` is set, read that JSON manifest before implementing. It binds the validated preparation to the Action snapshot and lists archived artifacts with SHA-256 hashes, assumptions, and refreshed deferred resources. Read each plan / analysis artifact and check its assumptions. Use `deferredResources[].contentPath` for refreshed content; `null` means the file is absent in this snapshot. Never reuse an old deferred value from the Prep plan. Report missing or changed inputs instead of inventing a replacement plan.
   Graph outputs also identify their stable `logicalKey` and immutable `version`; a retained output can originate from an older Snapshot but has been revalidated against this Action input. Consume only the versions in this manifest, not a similarly named historical archive or a newer live head.
3. Implement the changes strictly inside the assigned worktree directory.
4. Run relevant unit tests / typechecks before finishing.
5. Commit your changes in the worktree with a clear commit message.

## Boundaries
- Never merge into `main` or modify other tasks' worktrees.
- Never bypass failing checks; report blockers clearly in your summary output.
- If the task result or Run input is marked invalid, stop and report the superseded input; do not reset budgets or restore status to force publication. The caller owns explicit `task redo` after workers have stopped.
