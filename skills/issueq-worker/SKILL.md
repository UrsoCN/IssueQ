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
2. Implement the changes strictly inside the assigned worktree directory.
3. Run relevant unit tests / typechecks before finishing.
4. Commit your changes in the worktree with a clear commit message.

## Boundaries
- Never merge into `main` or modify other tasks' worktrees.
- Never bypass failing checks; report blockers clearly in your summary output.
