# Scheduler benchmark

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
