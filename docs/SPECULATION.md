# Bounded speculative preparation

Static scheduling remains the default. The controlled comparisons in
`benchmarks/README.md` show that extra preparation may reduce recomputation yet
increase wall time; they do not justify a universal concurrency increase.

## Optional measured policy

```json
{
  "scheduler": {
    "speculativePrepEnabled": true,
    "speculativeBudget": 4,
    "speculationPolicy": {
      "mode": "measured",
      "minSamples": 3,
      "windowSize": 20,
      "wasteBudgetMs": 500
    }
  }
}
```

The policy is frozen at daemon startup; `speculativeBudget` is still a hot-reloaded
hard slot cap (an explicit programmatic Supervisor override replaces that cap).
`minSamples` and `windowSize` are 1..200, with min <= window. `wasteBudgetMs` is
finite and 0..3600000. It budgets **estimated concurrent wasted tracked execution
time**, not cumulative spending, wall-clock deadlines, Token usage or dollars.

Observations come from the most recent `windowSize` terminal speculative Runs.
Started-to-terminal duration includes persistence/capture. Completed Prep needs
its first matching Snapshot validation; repeated assessments count once.
Unassessed or invalid-duration Runs are excluded, never assumed successful.
Failure/cancellation/timeout is counted as wasted work. An invalidated partial
plan conservatively counts the full original duration even if some artifacts
were retained. Pre-upgrade Runs lack a speculative marker and are not guessed.

For n usable samples and f invalidations, the deterministic policy uses:

```text
cost = max(1 ms, upper median tracked Prep duration)
risk = (f + 1) / (n + 1)
effectiveBudget = min(static cap, floor(wasteBudgetMs / (cost * risk)))
```

The smoothed risk is an empirical precaution, not a statistical confidence bound.
Below `minSamples` the policy uses the static cap. Mandatory Prep / REPREPARING,
Action, QA and Repair keep their existing quotas/priorities; measured policy
never bypasses dependencies, capacity, current-input checks or explicit approval.
Lowering a cap does not cancel already admitted work. An effective zero does not
spend on exploratory Workers; change policy/budget explicitly to explore again.

Scheduler Tick and manual speculative admission share the decision. Changed
decisions are deduplicated durable `SPECULATION_POLICY_DECIDED` events. Scheduler
status includes the most recent Tick decision (and an initial decision before
the first Tick), including sample coverage and fallback reason. Status/metrics
queries do not write decisions. A bounded window reduces observation work but
event lookups still depend on repository history.

## Obsolete specification protection

New Prep Runs capture the Task title, description and acceptance-criteria hash;
completed Preparation stores the same binding. This is independent of the legacy
execution input hash and does not rewrite old input keys.

- A change during startup is rejected at activation. A running obsolete Prep is
  stopped through the shared durable finalizer, process-group termination and
  owner-pin/Worktree cleanup. Without a current source result the Task returns to
  READY, preserving pause choice and retry counts. Late completion cannot publish
  an old manifest. Archived resources follow existing protected retention GC.
- A completed Prep with a changed or unknown specification is fully invalidated,
  including external Artifact consumers. It enters REPREPARING without retained
  partial context; a new full report is required. Coding that consumed a bound
  Prep also fails current-result checks if that specification changes.
- Merely publishing an unrelated Git commit does **not** cancel an RCU reader.
  File/contract changes continue through normal validation and selective
  reprepare. Existing DONE, redo, QA and delivery rules are not relaxed.

Migration 016 adds the durable bindings/marker. After upgrade, a legacy Prep with
no specification binding must reprepare once; old Run history is retained.
Budget rules, admission reduction, late projection, startup races, real process
cancellation, pin cleanup, upgrades and unchanged RCU readers have regressions.
These establish deterministic safety/work reduction, not real LLM ROI.
