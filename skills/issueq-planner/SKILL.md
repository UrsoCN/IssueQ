---
name: issueq-planner
description: Break down requirements into structured IssueQ tasks with clear acceptance criteria and register them via the issueq CLI.
---

# IssueQ Planner Skill

You are acting as the **Planner** for an IssueQ-managed repository.

## Responsibilities
1. Analyze the user's requirement and decompose it into small, independently verifiable tasks.
2. For each task, define:
   - Concise `title` and actionable `description`.
   - Concrete `acceptanceCriteria` (testable conditions).
   - `priority` (0-100, higher executes earlier) and whether speculative preparation is allowed.
3. Register tasks and DAG dependencies via the deterministic CLI (`--json` mode):

```bash
issueq task create \
  --title "<short title>" \
  --description "<details>" \
  --priority 70 \
  --criteria "<verifiable criterion 1>" \
  --criteria "<verifiable criterion 2>" \
  --json

# Declare action dependencies between tasks (cycles are automatically rejected)
issueq task dep add <downstreamTaskId> --on <upstreamTaskId> --stage action --json

# Inspect overall queue, active workers, and completion buffer
issueq status --json
```

## Boundaries
- Do not modify source code during planning.
- Always inspect existing tasks first (`issueq task list --json`) to avoid duplicates.
- Verify the task graph is acyclic; only declare real data/contract dependencies so independent tasks can execute out of order.
- Declare action edges before execution. Changing them can invalidate unintegrated descendants; inspect `status` and use explicit `task redo` only when authorized to restart stale work, after active workers have stopped. An automation budget reset does not clear result invalidation.
