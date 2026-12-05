---
name: issueq-integrate
description: Request and inspect IssueQ integration candidates, then approve an exact CI-validated version when the caller authorizes delivery. Does not directly merge or edit user branches.
---

# IssueQ Integration

Use the repository's `issueq integration` commands; Supervisor owns candidate construction, CI, target updates and recovery. Integration requests are independent of Task state and the task scheduler. `DONE` alone does not prove delivery to a particular target.

Before requesting, confirm the task's current source has passed QA for its current acceptance criteria and that delivery to the selected local branch is in scope. Supply the repository's actual deterministic CI argv; never substitute a no-op merely to obtain approval. The recommended target is `refs/heads/issueq/integration`, not checked out in any worktree.

```bash
issueq integration request <taskId> --target refs/heads/issueq/integration \
  --ci-command '["pnpm","test:ci"]' --idempotency-key <request-key> --json
issueq integration status <integrationId> --json
issueq integration list --task <taskId> --json
```

Reuse the key only when replaying the same request. A changed source, target baseline, specification, dependency graph or failed candidate needs a new request/key and new CI. Downstream action and integration inputs must already have matching deliveries to the same target; do not remove dependency edges to bypass this gate.

At `WAITING_APPROVAL`, inspect the exact source, target baseline, candidate diff, CI command/result and relevant requirements. Obtain the caller's approval if it has not already been granted for this delivery. Approval authorizes an asynchronous local target update; it is not just an informational acknowledgment.

```bash
issueq integration approve <integrationId> --candidate <candidate.commit> \
  --validation <validation.id> --approver <caller-or-reviewer-label> --json
```

Use the IDs from the inspected record, not a fresh HEAD or a different CI result. `approver` is an audit label, not authentication. Confirm `DELIVERED` and the recorded delivery receipt/Snapshot; `APPROVED` is not proof that the target changed.

On conflict, failed/inconclusive CI, stale bindings or dirty/checked-out targets, report the persisted failure and stop automatic delivery retries. Do not edit the main worktree, run reset/force operations, directly update refs, clear a receipt or forge Task status. Request any additional authority for source repair or target reconciliation, then create and validate a fresh candidate. See `docs/INTEGRATION.md` for supported target and upgrade boundaries.
