---
name: issueq-repair
description: Repair an IssueQ task in its assigned worktree using the persisted QA report and acceptance criteria supplied by Supervisor.
---

# IssueQ Repair Worker

Read the JSON file at `ISSUEQ_REPAIR_INPUT_PATH` before editing. It supplies `runId`, `taskId`, `targetCommit`, `qaRunId`, the complete `qaReport` and `acceptanceCriteria`; use it even if the original QA report file is gone.

Verify that the assigned IDs match the environment and `git rev-parse HEAD` equals `targetCommit`. If the input is missing, inconsistent or no longer applicable, report the blocker without changing another task or choosing a different base commit.

Address the reported defects in the assigned worktree, add regression coverage where appropriate, and run the relevant checks against the acceptance criteria. Commit the repair there and summarize the changes and verification evidence. Do not modify the main worktree or integrate the result.

Supervisor owns re-QA, retry budgets and dispatch. Do not start QA/Repair workers, reset automation budgets, change task status or bypass a recorded blocker. If a safe repair is not possible within the request, explain the remaining defect; ask the caller for any new authority required.
