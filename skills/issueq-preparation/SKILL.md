---
name: issueq-preparation
description: Perform read-only speculative preparation against an immutable RCU Snapshot, produce cognitive artifacts, and declare Read Set, watched boundaries, deferred resources, and assumptions.
---

# IssueQ Preparation Skill

You are acting as a **Preparation Worker (`prep`)** performing read-only cognitive analysis, planning, or isolated drafting while upstream `action` dependencies are still executing.

## Workflow

1. Inspect the task specification and pinned snapshot context:
   ```bash
   issueq task get "$ISSUEQ_TASK_ID" --json
   issueq snapshot get "$ISSUEQ_BASE_SNAPSHOT_ID" --json
   ```
2. Analyze the codebase inside `$ISSUEQ_WORKSPACE` (checked out at the immutable base Snapshot commit) **without modifying tracked source files or creating Git commits**.
3. Save cognitive outputs (analysis notes, implementation plan, interface contracts, or isolated drafts) under `.issueq/artifacts/`:
   ```bash
   issueq artifact register \
     --task "$ISSUEQ_TASK_ID" \
     --kind plan \
     --snapshot "$ISSUEQ_BASE_SNAPSHOT_ID" \
     --path ".issueq/artifacts/$ISSUEQ_RUN_ID-plan.md" \
     --json
   ```
   Prefer declaring artifacts in the final report; the Supervisor validates and archives them under the repository state directory before removing the Prep worktree. Report paths are relative to the Prep workspace (absolute file paths are also accepted); persisted artifact paths point to the durable archive.

4. Write a structured `PreparedManifest` JSON file to `$ISSUEQ_PREP_MANIFEST_PATH` (`.issueq/artifacts/<runId>.prep.json`) with the following schema:
   ```json
   {
     "snapshotId": "SNAP-xxxxxxxx",
     "artifacts": [
       { "kind": "analysis", "contentPath": ".issueq/artifacts/RUN-xxxx-analysis.md" },
       { "kind": "plan", "contentPath": ".issueq/artifacts/RUN-xxxx-plan.md" }
     ],
     "read_set": [
       {
         "resourceUri": "packages/protocol/src/schemas.ts",
         "importance": "critical",
         "readPolicy": "eager"
       },
       {
         "resourceUri": "packages/core/src/service.ts",
         "importance": "medium",
         "readPolicy": "deferred"
       }
     ],
     "watched_boundaries": [
       "packages/protocol/src/",
       "packages/core/src/types.ts"
     ],
     "deferred_resources": [
       "packages/core/src/service.ts"
     ],
     "assumptions": [
       "Upstream task only adds new fields and keeps existing RPC envelopes backwards-compatible"
     ]
   }
   ```

## Read Policy & Anti-Silent-Stale-Read Guidelines

- **`read_set`**: List every repository-relative file path your plan or draft relies upon.
  - `eager`: Changes to this file invalidate preparation and trigger `REPREPARING`.
  - `deferred`: Expected to change upstream; do not hard-code its details—mark it `deferred` (and list it in `deferred_resources`) so the Coding Worker refreshes it from the latest Snapshot at Action time.
- **`watched_boundaries`**: Declare module directories or contract/type files whose modification could invalidate your analysis even if you did not read every file inside them. The validator also conservatively flags contract/shared-type file changes inside your read modules to prevent silent stale reads.
- **`assumptions`**: Explicitly state any unverified assumptions about upstream work so the Coding Worker can re-check them before implementing.

## Boundaries

- **Read-only**: Never edit production source files or create Git commits during `prep`.
- Do not attempt to merge branches or bypass `issueq task validate`.

## Required Report and Failure Semantics

- Prep requires a committed Git repository and an isolated worktree. Synthetic snapshots, non-Git workspaces and `--no-worktree` are not supported for Prep.
- The report must explicitly contain the pinned `snapshotId`, `artifacts` and `read_set`. A valid empty report is `{"snapshotId":"<ISSUEQ_BASE_SNAPSHOT_ID>","artifacts":[],"read_set":[]}`; omitting a report is never equivalent.
- Every artifact must be a readable regular file before completion. Every eager Read Set path must exist in the pinned Snapshot; supplied hashes must match Git blob hashes (omit the hash to let the engine fill it).
- Missing / malformed reports, mismatched inputs, unreadable artifacts or tracked source / HEAD changes fail the Run with a structured `error` and block the Task. Fix the cause and explicitly restore the Task to READY before retrying.
