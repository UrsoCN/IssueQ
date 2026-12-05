---
name: issueq-preparation
description: Perform read-only IssueQ preparation against an immutable Snapshot, declare Artifact dependencies and inputs, and recompute only the invalid subgraph when a partial Reprepare manifest is supplied.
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
3. Save cognitive outputs (analysis notes, implementation plans, interface contracts, or isolated drafts) as untracked files under `.issueq/artifacts/` in the Prep workspace. Declare them in the final report; the Supervisor validates and archives them before removing the worktree. Paths are workspace-relative or absolute; do not register incomplete intermediate outputs as validated artifacts.

4. Write a structured `PreparedManifest` JSON file to `$ISSUEQ_PREP_MANIFEST_PATH` (`.issueq/artifacts/<runId>.prep.json`) with the following schema:
   ```json
   {
     "snapshotId": "SNAP-xxxxxxxx",
     "artifacts": [
       {
         "logicalKey": "analysis",
         "kind": "analysis",
         "contentPath": ".issueq/artifacts/analysis.md",
         "read_set": [{ "resourceUri": "packages/protocol/src", "resourceKind": "directory", "readPolicy": "selective" }],
         "dependsOn": []
       },
       {
         "logicalKey": "plan",
         "kind": "plan",
         "contentPath": ".issueq/artifacts/plan.md",
         "read_set": [],
         "dependsOn": ["analysis"]
       }
     ],
     "read_set": [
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
  - `eager` / `selective`: Changes invalidate the owning Artifact and its transitive consumers. Directory hashes include additions and removals; `contract` resources use explicit Snapshot contract hashes or a contract file's blob hash.
  - `deferred`: Expected to change upstream; do not hard-code its details—mark it `deferred` (and list it in `deferred_resources`) so the Coding Worker refreshes it from the latest Snapshot at Action time.
- **`watched_boundaries`**: Declare module directories or contract/type files whose modification could invalidate your analysis even if you did not read every file inside them. The validator also conservatively flags contract/shared-type file changes inside your read modules to prevent silent stale reads.
- **`assumptions`**: Explicitly state any unverified assumptions about upstream work so the Coding Worker can re-check them before implementing.

## Artifact identity and partial Reprepare

- Use a unique stable `logicalKey` for each cognitive output. Declare its inline `read_set` and `dependsOn` explicitly; empty arrays assert no inputs, omitted declarations force conservative invalidation on changes. Global Read Sets / boundaries apply to every output. Do not fabricate random Artifact IDs for read ownership.
- `dependsOn` refers to a same-report logical key, a retained local key during patching, or an exact current VALID external Artifact ID. Cycles, missing inputs and superseded external versions are rejected. Content and version bindings are immutable; never overwrite a retained version.
- When `$ISSUEQ_REPREPARE_INPUT_PATH` is set, read it first. It binds the target Snapshot, `invalidKeys`, `expectedHeads`, execution versions, and SHA-256-verified copies of `retainedArtifacts`. Read retained inputs as needed, but produce replacements for **exactly** `invalidKeys`.
- Write `"mode":"patch"` and copy the complete `expectedHeads` map into the final report; keep the pinned `snapshotId` and required global `read_set` array. New outputs retain their logical keys and declare their new inputs. The engine checks the context again at activation and completion. If input versions move, report the obsolete context; do not edit heads or statuses to force the patch through.
- A harness that cannot perform partial recomputation may emit a legacy or keyed full report instead; this replaces the whole preparation and forfeits selective reuse.

## Boundaries

- **Read-only**: Never edit production source files or create Git commits during `prep`.
- Do not attempt to merge branches or bypass `issueq task validate`.

## Required Report and Failure Semantics

- Prep requires a committed Git repository and an isolated worktree. Synthetic snapshots, non-Git workspaces and `--no-worktree` are not supported for Prep.
- The report must explicitly contain the pinned `snapshotId`, `artifacts` and `read_set`. A valid empty report is `{"snapshotId":"<ISSUEQ_BASE_SNAPSHOT_ID>","artifacts":[],"read_set":[]}`; omitting a report is never equivalent.
- Every artifact must be a readable regular file before completion. Every eager resource must exist; supplied resource hashes must match the pinned Snapshot's resource hash (omit them to let the engine fill them). Artifact content hashes, when supplied, must match SHA-256. Only files support deferred refresh.
- Missing / malformed reports, mismatched inputs, unreadable artifacts or tracked source / HEAD changes fail the Run with a structured `error` and block the Task. Fix the cause and explicitly restore the Task to READY before retrying.
