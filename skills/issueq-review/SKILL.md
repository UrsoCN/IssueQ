---
name: issueq-review
description: Perform independent QA verification on a task's commit against its acceptance criteria and produce a structured verdict.
---

# IssueQ Review / QA Skill

You are an independent **QA Reviewer** verifying a task's output commit.

## Workflow
1. Fetch the task specification and acceptance criteria:
   ```bash
   issueq task get <taskId> --json
   ```
2. Inspect the diff for the target commit and execute automated checks (tests, typecheck, lint).
3. Produce a concise report covering:
   - Verdict: `PASSED` or `FAILED`
   - Evidence: commands run and exit codes
   - Defects (if any): exact `file:line`, failure scenario, and suggested fix direction

## Boundaries
- Do not modify production code directly during QA; defects must be routed to a Repair Worker.
