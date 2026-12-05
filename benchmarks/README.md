# Benchmarks

## Controlled subprocess workflow comparison

Run `pnpm build && node benchmarks/workflow.mjs`. Defaults: three rounds, all four
modes and three scenarios, 60 ms per preparation unit and 120 ms per Action.
Use `--rounds 1 --scenarios mixed --modes selective,deferred --prep-unit-ms 1
--action-ms 1` for a short check. Output is one JSON report, with each sample's
durable B1 metrics, final output hash, preparation units, wall time and grouped
median/min/max. Policy order rotates each round. Invalid options or incorrect
results fail the process; a failed run is not a successful benchmark report.

| Mode | Preparation and changes |
| --- | --- |
| baseline | Three units after dependencies finish, with no overlap |
| eager | Same three units early; any watched change recomputes all three |
| selective | Per-artifact file declarations; only changed units recomputed |
| deferred | Same selective graph; hint bytes refreshed from Action input |

Chain changes each child's left input; fanout changes each child's hint; mixed
is a diamond, changing left and hint independently while right remains stable.
All modes must produce identical expected bytes, including upstream results.
Workers read actual archived Action artifacts / deferred copies, commit in real
isolated Worktrees and pass through Supervisor admission and durable completion.
The main branch/files remain unchanged. Temporary repositories are cleaned up.

This isolates the preparation policy using explicit RPC launch order; it does
not benchmark the automatic scheduler, QA, human approval or Integration delivery.
Times include subprocess/Git overhead and result projection; `deliveredMs` is
unknown because there is no delivery. Worktree peaks are sampled. The harness
adds an end-of-sample artifact disk observation, not a continuous disk maximum.
Workers are controlled programs, **not LLMs**: Token usage and cost stay unknown.
Artificial delays and small graphs cannot establish real-agent speedups or
economic benefit. For real Harness comparisons use a separate, explicitly
enabled experiment and report model, prompts, usage coverage and correctness.

Measured on Linux x64 / Node 22.23.2, 2026-12-06, three rounds per cell (median ms;
60 ms/unit, 120 ms/Action). All 36 workflows passed content checks:

| Scenario | Baseline | Eager | Selective | Deferred |
| --- | ---: | ---: | ---: | ---: |
| chain | 1874 | 1972 | 1638 | 1614 |
| fanout | 857 | 953 | 873 | 642 |
| mixed | 1344 | 1446 | 1375 | 1242 |

Preparation unit counts were stable in all rounds: baseline 9, eager 18;
selective 12/12/15 and deferred 12/9/12 (chain/fanout/mixed). Eager was slower
than baseline everywhere; selective reduced recomputation but was still slower
in fanout/mixed. These observations support keeping speculative optimization
opt-in, not assuming universal speedups. The JSON report includes raw samples
and spread; rerun for your hardware/workload rather than treating these values
as performance guarantees. No Token/cost figures were reported.

## Scheduler microbenchmark

Run `pnpm build && node benchmarks/scheduler.mjs`. The benchmark builds a temporary
SQLite chain DAG, measures a cold queue build, a cached build, and a forced
SchedulerLoop tick with coding quota zero. SQL counts include statement executions
(not PRAGMA); timer delay measures synchronous event-loop blocking. No workers run.

Measured on Linux x86_64 / Node 22 on 2026-12-05 (milliseconds, one sample):

| Tasks | Version | Cold build | Warm build | Tick | Tick SQL | Timer delay |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1,000 | Before R9 | 48.49 | 51.29 | 44.87 | 508 | 45.13 |
| 1,000 | R9 | 9.39 | 4.28 | 4.21 | 8 | 4.23 |
| 10,000 | Before R9 | 4932.25 | 4211.04 | 4126.92 | 508 | 4126.98 |
| 10,000 | R9 | 89.11 | 40.77 | 35.60 | 8 | 35.64 |

The old implementation inspected only 500 READY tasks; R9 inspects every candidate.
Topology changes invalidate cached fanout through dependency event sequence numbers;
SQLite data_version also invalidates on writes from another connection. Task status
is refreshed in one batch every pass. Descendant bitsets deduplicate diamonds and
use at most 64 MiB; larger graphs fall back to bounded-memory traversal.

These are local measurements, not latency guarantees. The 10k warm scan is well below
the default heartbeat interval, but custom short leases, denser graphs, and graphs
beyond the bitset memory cap require their own measurements. SQL/Git/worker launch
costs outside this controlled queue workload are not included.
