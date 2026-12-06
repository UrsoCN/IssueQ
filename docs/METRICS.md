# Workflow metrics

`issueq metrics --json` returns versioned measurements from durable events and Run
results. `issueq metrics --task T --json` filters Task, Run and Integration records;
resource samples always describe the repository, not the selected Task. The
`workflow.metrics` RPC uses the same Core projection. Both online and offline
queries are read-only and do not advance event cursors.

## Measurement boundaries

- `tasks[].stateMs` sums Task state intervals; an active interval ends at `asOf`.
  `timingIncomplete` flags inconsistent or missing historical state evidence.
  `deliveredMs` measures creation to the first `INTEGRATION_DELIVERED` event, not
  creation to `DONE`. It is `null` without actual delivery evidence.
- `runs[].queueMs` measures Run creation to `RUN_STARTED`, not time waiting in
  the Task scheduler. `executionMs` measures start to terminal projection and
  includes result capture/persistence. Active Runs end at `asOf`; a terminal Run
  without a known start/end returns `null` rather than inventing a duration.
- `integrations[].stageMs` covers queued, build, CI, approval wait and delivery
  intervals. Its `deliveredMs` starts at the Integration request. This is distinct
  from Task end-to-end delivery time and includes human approval waiting.
  `INTEGRATION_VALIDATED` begins approval wait only for `WAITING_APPROVAL`;
  failed/stale validation stops timing at that event, not at query time.

## Reported usage, not estimates

CLI Agent structured output can include `tokenUsage: { input, output }` (nonnegative
integers) and `costUsd` (finite, nonnegative, including zero). Built-in process
recovery parses the same fields from durable stdout. Missing or invalid values
remain `null`; IssueQ does not infer pricing or Token usage from elapsed time.

The first valid report for each Run/field is persisted with an idempotent
`RUN_USAGE_REPORTED` event. Usage is evidence independent of the terminal decision:
late usage may be saved after cancellation wins or Git capture fails, but cannot
change that decision. Replay and repeated queries do not double count. Legacy
result JSON remains a fallback when no usage event exists.

Aggregate `inputTokens`, `outputTokens` and `reportedCostUsd` sum reported values
only. Always inspect `usageReportedRuns` / `usageMissingRuns` and
`costReportedRuns` / `costMissingRuns`; a partial total is not the cost of the
whole workflow. With no reports the total is `null`, not zero.

## Reuse and resources

`artifactsCreated` and `artifactsReused` count Preparation report operations
(including the versions actually retained by a partial patch).
`artifactsInvalidated` counts keys named by failed validations, not unique lifetime
artifacts. `repreparations` counts transitions into REPREPARING and
`resultInvalidations` counts result revocations. These are work/decision counters,
not claims about LLM savings.

`peaks.trackedRuns` reconstructs concurrent admitted Runs, including startup,
from durable Run events. Runtime records deduplicated Worktree inventory samples
at lifecycle/scheduler refresh points. `sampledWorktrees` is an observed peak,
not a continuous filesystem maximum. Optional `artifactBytes` samples can be
provided by a measurement harness; normal Runtime refresh does not recursively
scan artifacts for byte usage. An unobserved peak is `null`. Failed startup and
between-sample changes may not be represented.

The projection scans durable history; querying very large repositories is not a
constant-time operation. Missing pre-upgrade evidence cannot be recovered from
the current state alone. Controlled Worker benchmarks and real harness results
must be reported separately, with workload, correctness and coverage disclosed.

Optional measured speculative admission uses bounded durable observations,
not inferred Token pricing; its rules and specification protection are documented
in `docs/SPECULATION.md`.
