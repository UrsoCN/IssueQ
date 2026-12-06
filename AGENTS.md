# AGENTS.md

This file provides guidance to agents when working with code in this repository.

## Project Overview

IssueQ is a local-first, cross-harness, asynchronous out-of-order multi-agent execution engine for Coding Agents. Its core principle is **Agent handles intelligent decisions; deterministic code enforces state, scheduling, isolation, and integration**.

Refer to `DESIGN.md` for the full architecture specification, `TODO.md` for current milestone progress, and `docs/面向Coding_Agent的异步乱序多Agent执行引擎.md` for the original conceptual design.

## Current Status (0.5 baseline / Core Review Complete)

The repository implements **Phase 0 (execution loop)**, **Phase 1 (out-of-order task scheduler)**, **Phase 2 (two-phase Preparation/Action & RCU Snapshot)**, opt-in automatic QA/Repair, safe local integration and immutable Artifact DAG / selective reprepare across 5 TypeScript workspace packages and 6 `SKILL.md` guides. The 0.4 release passed 35 Vitest suites / 166 tests; development passes 69 suites / 369 tests and coverage gates. Milestone 3–5 and B1–B3 are included in the reachable local Tag `0.5`; H1–H6 are later development checkpoints, not a new tag or remote publication. TODO now contains only opt-in ecosystem adapters.

- **Implemented (Milestone 0 — Tag `0.1`)**:
  - Zod protocol schemas, error/exit codes, QA report & CLI adapter config schemas (`@issueq/protocol`).
  - SQLite WAL EventStore with idempotency keys & cursors, 3 orthogonal state machines, lease/heartbeat tracking, and >96-byte Unix Socket fallback (`@issueq/core`).
  - `execFile`-based Git helpers, `WorktreeManager` with expired-worktree cleanup, commit capture, and `refs/issueq/runs/<runId>` / `refs/issueq/tasks/<taskId>` ref anchoring (`@issueq/git`).
  - `SupervisorDaemon` with singleton lock (`.issueq/supervisor.lock`), PID/orphan-process `SIGTERM -> SIGKILL` crash recovery (`AgentRun` & `QARun`), lease/heartbeat watchdog, cross-entity `Task` / `AgentRun` / `QARun` state transitions, isolated QA worktree execution & structured `.qa.json` verdict parsing, plus `MockAdapter`, `ShellAdapter`, and `CliAgentAdapter` (`@issueq/runtime`).
  - Thin Commander CLI with auto-started detached daemon, RPC write routing when daemon is running, `run wait`, `qa submit | status | list`, and cross-process E2E & SIGKILL recovery suites (`@issueq/cli`).
- **Implemented (Milestone 1 — Tag `0.2`)**:
  - Task DAG cycle detection (`CYCLIC_DEPENDENCY`), `DependencyChecker`, and `task.dep.*` RPC + `issueq task dep add|remove|list|check` (`@issueq/core`, `@issueq/runtime`, `@issueq/cli`).
  - Per-role concurrency limits & `maxWorktrees` in `.issueq/config.json` plus `ResourceScoreboard` with slot/worktree tracking and backpressure reporting (`@issueq/core`).
  - Deterministic `PriorityCalculator` (role tier + explicit priority + transitive downstream fanout + anti-starvation wait boost), `IssueQueue`, and event-driven + periodic-tick `SchedulerLoop` with `scheduler_loop` event cursor fallback (`@issueq/core`, `@issueq/runtime`, `issueq scheduler start|pause|tick|status`).
  - SQLite `completion_buffer` (migration `002_milestone1_completion_buffer`), automatic completion recording & QA status sync, and top-level `issueq status` overview (`workflow.status` RPC + offline readonly mode).
- **Implemented (Milestone 2 — Tag `0.3`)**:
  - RCU-inspired `SnapshotManager` (`packages/core/src/snapshot.ts`) & migration `003_milestone2_snapshots_artifacts_readsets` (`snapshots`, `artifacts`, `read_sets`, `task_preparations`, `agent_runs.base_snapshot_id`) with non-blocking snapshot publication, `ref_count` acquire/release, and `gc_eligible` tracking, backed by `captureGitFileHashes` (`@issueq/git`).
  - Conservative `SnapshotValidator` (`packages/core/src/validator.ts`) supporting `PreparedManifest`, `eager`/`deferred` policies, `watched_boundaries`, and same-module contract/shared-type anti-silent-stale-read checks (`VALIDATING -> ACTION_READY / REPREPARING`).
  - Two-phase speculative scheduling (`PREPARING -> PREPARED -> WAITING_DEPENDENCY -> VALIDATING -> ACTION_READY / REPREPARING`) with `speculativePrepEnabled` & `speculativeBudget`, automatic validation on upstream completion, CLI `issueq snapshot`, `issueq artifact`, `issueq task prepare`, `issueq task validate`, and `skills/issueq-preparation/SKILL.md`.
- **Review P1 R1–R6 complete**: task-specific validated Action inputs, atomic/idempotent admission, run-owned Snapshot pins, QA commit/attempt gating, fail-closed isolated Prep with durable artifacts, and migration 008 durable completion intents with atomic cross-entity projection and startup reconciliation. Shell/CLI workers use a PID-journaled bootstrap and post-persistence activation barrier.
- **0.4 / Review P2 R7–R12 complete**: SHA-256-verified Action artifact manifests and refreshed deferred inputs; strict config and effective settings; unbounded scheduling candidates and batched/cached fanout; canonical paths and current valid artifact dependencies; persisted diagnostics, actual worktree capacity and protected retention GC; 0.3 upgrade / singleton / process-group regressions and CI release dry-run. Linux / Node >=22 is the verified runtime platform.
- **Implementation order after 0.4**: Milestone 3 implements automatic QA/Repair and dependent-result validity; Milestone 4 adds safe integration and delivery; Milestone 5 adds Artifact DAG and selective reprepare. Workflow measurements span these milestones; dynamic speculative policies follow measured evidence (see `TODO.md`). Completed work is archived in `RELEASE_NOTE.md`, not retained as checked TODO entries.
- **Milestone 3 complete, unreleased**: opt-in automatic QA/Repair shares atomic admission and capacity checks; migration 011 persists separate loop budgets, pause/reset and full QA reports; Repair receives a commit-bound input manifest. Migration 012 binds execution dependency commits and edges, invalidates unintegrated descendant results, gates stale QA/delivery and supports explicit `task redo`. Automatic QA requires a valid structured report. 42 suites / 198 tests cover the workflow and real SIGKILL recovery; no new release tag yet. Safe integration is Milestone 4.
- **Milestone 4 complete, unreleased**: migrations 013–014 persist independent Integration requests / candidate CI / exact approvals / delivery intents and QA specification hashes. Explicit argv CI runs in isolated Worktrees; same-target action/integration source versions must be delivered first. Target CAS and a Git receipt share one ref transaction; RPC/Worker-result mutation barriers and receipt-backed replay cover real SIGKILL windows. Only un-checked-out local target branches are supported, with a clean main worktree; no push or main index/file edits. See `docs/INTEGRATION.md`.
- **Milestone 5 complete, unreleased**: migration 015 adds immutable logical Artifact versions / heads / dependency edges and durable invalid-subgraph context. File/directory/contract hashing, per-artifact declarations, conservative contract checks and transitive external invalidation govern reuse. Partial Prep receives verified retained bytes, binds exact heads/inputs, and Action consumes validated current versions; late patches fail closed and release owner pins. See `docs/ARTIFACTS.md` and Preparation / Worker Skills. Measurements and bounded evidence-based speculative policies remain in TODO.
- **B1 complete, unreleased**: `issueq metrics` / `workflow.metrics` reconstruct durable timing, actual delivery, reported usage/cost and operation counts without query-side writes. First valid per-Run usage survives cancellation/capture failure/replay; Worktree peaks are explicitly sampled and absent usage is unknown. See `docs/METRICS.md`; controlled Worker experiments and bounded policies remain in TODO.
- **B2 complete, unreleased**: `benchmarks/workflow.mjs` compares four policies across chain/fanout/mixed workloads with actual subprocesses, Worktrees, verified Action bytes and final results. Three rounds / 36 workflows passed; controlled delays are not LLM benefit evidence and no usage/cost is invented. See `benchmarks/README.md`.
- **B3 complete, unreleased**: static default and opt-in measured admission share bounded durable Prep evidence, conservative failure estimates and a hard slot cap. Migration 016 binds Preparation specifications and speculative markers; changed/unknown specs require full reprepare, obsolete workers use durable finalization and owner cleanup, and unrelated commits do not cancel RCU readers. No monetary/Token budget or universal speedup is claimed. See `docs/SPECULATION.md`.
- **Review H1 complete, unreleased**: 256 KiB UTF-8 stdout tails retain normal and durable crash-recovery evidence while preserving full logs; RPC disconnect / response-ID / UTF-8 / 1 MiB request limits and tracked Socket shutdown are covered. Log/report failures and secondary Server/watchdog/finalizer reporting errors are isolated. Remaining core Review checkpoints precede optional ecosystem adapters (see `TODO.md`).
- **Review H2 complete, unreleased**: targeted live-pin / observed Worktree / known Task-ref recovery skips processed history and bogus cleanup diagnostics. Migration 017 supplies lookup indexes and a trigger-maintained legacy-finalization delta; old rows are backfilled once. IMMEDIATE migration rechecks and failed-open cleanup cover real simultaneous new/0.3 openers.
- **Review H3 complete, unreleased**: two-stage mutation exclusion drains in-flight tick/build/watchdog/launch/finalizer chains without self-waiting delivery, then freezes later projections/diagnostics/heartbeats and renews healthy leases before resuming. Read-only dependency/completion queries remain available. Prep source realpaths are contained; root-directory contract checks, terminal CI timing and fail-closed per-Worktree GC are covered.
- **Review H4 complete, unreleased**: scalar Snapshot pin/release and single fresh Prep Git capture avoid redundant manifest work; reconciliation shares per-pass graph data and batched result Runs without caching graph contents across ticks. Same-value samples avoid writer transactions, configuration/schema caches track file and peer-DDL changes without leaking rollback state, and storage byte scans share a one-second TTL while capacity stays current. Startup rereads Task/Repair inputs and rejects blocked activation; prompt adapters receive Prep/Reprepare guidance, command adapters preserve executable instructions. Remaining Review work is H5–H6.

- **Review H5 complete, unreleased**: `RPC_METHODS` owns input/output/readonly contracts, `DaemonClient.call` infers results and validates both ends, and `callRaw` is explicit unknown-result transport. Runtime shares canonical-root daemon discovery/startup with a caller-provided cooperative launcher and overall deadline; existing PID Socket metadata remains authoritative. Read-only `run.list`, `task.preparation.get`, and `integration.prerequisites` are available. See `docs/RPC.md`; H6 remains in TODO.

- **Review H6 complete, unreleased**: `event.wait` is a read-only, bounded catalog method with fixed cursor sampling, type/entity filters, safe high-water pagination and disconnect/shutdown cleanup. `EventStore.subscribe` emits coalesced hints only; Runtime rereads committed rows and polls peer writers at 100ms while waiting, without joining mutation drains. `waitForRun` shares event-backed online and readonly offline waiting with CLI; wait timeouts never cancel Workers or start a daemon. See `docs/RPC.md` for limits and consumption semantics.

## Common Commands

Requires Node.js >= 22 and pnpm (managed via `pnpm-workspace.yaml`, with `allowBuilds` enabled for `better-sqlite3` and `esbuild`).

```bash
pnpm install              # Install dependencies and build native modules
pnpm build                # Compile all packages via TypeScript project references
pnpm typecheck            # Type-check production source and TS tests without emitting
pnpm lint                 # Check ESM .js imports and package layer boundaries
pnpm test                 # Build and run all three Vitest projects
pnpm test:watch           # Watch unit/integration tests against source, without building
pnpm test:unit            # Pure rules and offline smoke-support tests
pnpm test:integration     # Real SQLite/Git/runtime integration tests against source
pnpm test:e2e             # Build and exercise the CLI in child processes
pnpm test:ci              # Build/typecheck/lint/all tests/coverage thresholds
pnpm release              # Run build/typecheck/lint/test and sync package.json versions
pnpm clean                # Remove tsbuildinfo and build outputs
pnpm issueq --help        # Run the built CLI binary (node packages/cli/dist/bin.js)
```

`scripts/agent-smoke.mjs` supports opt-in OpenCode v2+ and DeepSeek Harness (`dsh headless`) live tests. Configure `DEEPSEEK_API_KEY` and `ISSUEQ_SMOKE_PLATFORM=none|opencode|deepseek-harness|all` in `.env` or the environment. Both `pnpm release` and `pnpm release --dry-run` run enabled smoke tests after local checks when credentials and supported apps are available; failures block version synchronization. `--dry-run` prevents version writes, not live API calls. Use `node scripts/agent-smoke.mjs --check` for configuration / version checks without API calls.

> Note: Do **not** insert `--` between `pnpm issueq` and flags — pnpm passes `--` through to `node packages/cli/dist/bin.js`, causing Commander to reject it.

Run a single test file or test case:

```bash
pnpm test:integration packages/core/test/core.integration.test.ts
pnpm vitest run -t "spawns async mock worker"
```

**Important:** Unit/integration projects alias workspace packages to `src/index.ts`, so they need no build and watch source changes directly. E2E uses production exports (`./dist/index.js`); `pnpm test` and `pnpm test:e2e` build automatically. Run `pnpm build` before invoking `pnpm issueq` or running raw `pnpm vitest run --project e2e`. See `docs/TESTING.md` for the TDD workflow and coverage limits.

## High-Level Architecture

The repository is a strict-ESM TypeScript monorepo (`moduleResolution: "NodeNext"` — relative imports **must** include `.js` extensions; `strict: true`; `noUncheckedIndexedAccess: true`). Packages follow a strict downward dependency graph designed so CLI, and future `packages/mcp` / `packages/dsh-plugin` adapters, remain thin transports over the same core and daemon:

```mermaid
flowchart TB
    cli["packages/cli<br/>(and future mcp / dsh-plugin)"]
    runtime["packages/runtime<br/>SupervisorDaemon · DaemonClient · RPC · AgentAdapters"]
    core["packages/core<br/>IssueQService · SQLite EventStore · State Machines"]
    git["packages/git<br/>execFile git helpers · WorktreeManager"]
    protocol["packages/protocol<br/>Zod schemas · error/exit codes · envelopes · RPC types"]

    cli --> runtime
    cli -.->|"init / read-only / Phase 0 CRUD"| core
    cli -.->|"repo root & HEAD detection"| git
    cli --> protocol
    runtime --> core
    runtime --> git
    runtime --> protocol
    core --> protocol
    git --> protocol
```

### Package Boundaries & Key Mechanics

- **`@issueq/protocol`** (`packages/protocol/src/`): Single source of truth for Zod schemas (`schemas.ts`), domain enums (`enums.ts`: `TaskStatus`, `AgentRunStatus`, `QARunStatus`, `AgentRole`, `DependencyStage`, `ReadPolicy`, `EventType`, `ErrorCode`), `IssueQError` / `toIssueQError`, CLI exit-code mapping (`ERROR_EXIT_CODE`), JSON response envelopes (`okEnvelope` / `errEnvelope`), and JSON-RPC 2.0 frames (`envelope.ts`). Keep IO out of this package and keep Zod encapsulated here so callers/transports share one contract.
- **`@issueq/core`** (`packages/core/src/`):
  - Persistence (`db.ts`) uses synchronous `better-sqlite3` in WAL mode with `foreign_keys = ON`, `busy_timeout = 5000`, and append-only SQL migrations 001–017, including review, workflow/provenance, integration/QA-specification, Artifact DAG, Preparation-specification and indexed recovery migrations. Artifact versions use `artifact_heads` / `artifact_dependencies`; Integration uses `integrations`, `integration_validations`, `integration_approvals` and `integration_deliveries` in addition to execution/snapshot tables. Migration 017 backfills `agent_runs.legacy_finalization_pending`; triggers maintain this derived recovery marker with terminal statuses and finalization intent insertion/deletion.
  - **Atomic Event Sourcing + Projection** (`service.ts`, `event-store.ts`): Every state mutation in `IssueQService` runs inside a single synchronous `db.transaction(...)` that appends to `events` (`EventStore`, supporting `idempotency_key` and named `event_cursors`) and updates the projection tables.
  - **Three orthogonal state machines** (`state-machine.ts`): `Task`, `AgentRun`, and `QARun` have independent transition tables enforced via `assert*Transition`. Phase 0/1 tasks may take the shortcut `READY -> ACTION_READY -> EXECUTING`; Phase 2+ expands through `PREPARING -> PREPARED -> WAITING_DEPENDENCY -> VALIDATING`.
  - **Out-of-order scheduling & speculative preparation primitives** (`dag.ts`, `scoreboard.ts`, `scheduler.ts`, `snapshot.ts`, `validator.ts`): `DependencyChecker` + cycle detection + transitive fanout counts, `ResourceScoreboard` concurrency/worktree/`speculativeBudget` quotas & backpressure reporting, deterministic `PriorityCalculator` + `IssueQueue`, RCU `SnapshotManager`, and conservative `SnapshotValidator`.
  - Never spawn subprocesses, open sockets, or parse CLI arguments in `@issueq/core`.
- **`@issueq/git`** (`packages/git/src/`): Wraps Git via `execFile("git", ...)` (`git.ts`, no shell interpolation) and manages isolated per-run worktrees under `.issueq/worktrees/` via `WorktreeManager` (`worktree.ts`). Do not put task state-machine logic here.
- **`@issueq/runtime`** (`packages/runtime/src/`):
  - **Daemon + Thin Client process model** (`supervisor.ts`, `scheduler-loop.ts`, `rpc.ts`): `SupervisorDaemon` is the long-lived process per repository, listening on `.issueq/supervisor.sock` with newline-delimited JSON-RPC 2.0, recording `.issueq/supervisor.pid`, and running the event-driven + periodic-tick `SchedulerLoop` with `ResourceScoreboard`. Client exit never terminates running workers.
  - On startup, `SupervisorDaemon` runs orphan recovery (`recoverOrphanRuns`), replays durable completion intents, reconciles legacy terminal Runs and cleans owner pins / temporary Worktrees. Built-in process adapters execute only after PID and Task/QA persistence; custom adapters must provide equivalent durable tracking when spawning processes.
  - Async RPCs (`run.spawn`, `qa.submit`) return immediately once the worker starts; completion callbacks asynchronously transition run state and append events.
  - Worker execution is abstracted behind `AgentAdapter` / `AdapterRegistry` (`adapter.ts`, handle-based `start(req) -> AgentRunHandle` with `MockAdapter` for deterministic tests and `ShellAdapter` for shell/CI commands).
- **`@issueq/cli`** (`packages/cli/src/`): Thin Commander wrapper (`index.ts`, `bin.ts`, `daemon-launcher.ts`, `output.ts`) over `IssueQService` and `DaemonClient` (auto-spawning a detached `issueq daemon run` when invoking async daemon commands). Outputs structured JSON envelopes whenever `--json`, `ISSUEQ_OUTPUT=json`, or non-TTY stdout is detected. Never embed state-machine transitions, raw SQL, or Git commands inside CLI handlers.
- **`skills/`**: Cross-harness `SKILL.md` workflow instructions (`issueq-planner`, `issueq-preparation`, `issueq-worker`, `issueq-review`, `issueq-repair`, `issueq-integrate`) that teach agents how to invoke the CLI and respect role boundaries.

### Per-Repository State Layout

Running `issueq init` creates `.issueq/` (gitignored) in the target repository root (`packages/core/src/paths.ts`):
`config.json`, `issueq.db`, `supervisor.pid`, `supervisor.sock`, `worktrees/`, `artifacts/`, and `logs/`.

## Development Conventions

- **Schema-first changes**: When adding a command, RPC method, or event, start in `@issueq/protocol` (enums + Zod input/output schemas), then implement atomic persistence in `@issueq/core`, wire RPC handling in `SupervisorDaemon` (`@issueq/runtime`), and finally expose the thin command in `@issueq/cli`.
- **Append-only SQL migrations**: Never modify an existing entry in `MIGRATIONS` (`packages/core/src/db.ts`); always append a new numbered migration version.
- **No shell-interpolated Git calls**: Always route Git commands through `runGit` (`execFile("git", args)`) in `@issueq/git`.
- **Documentation diagrams**: Prefer **Mermaid** code blocks (` ```mermaid `) over ASCII art for architecture diagrams, dependency graphs, state machines, and sequence flows across repository documentation (`README.md`, `DESIGN.md`, `AGENTS.md`, `docs/`). Reserve plain-text trees for simple directory/file layouts.
- **TDD and test hygiene**: Name tests `*.unit.test.ts`, `*.integration.test.ts`, or `*.e2e.test.ts` (offline script tests use `*.unit.test.mjs`). Write a failing behavior test before changing a contract or rule. Use `test/helpers.ts` for isolated temporary repositories, immediate resource registration and reverse-order cleanup; use `ControlledAdapter` for completion ordering and shared `waitFor` for observable state. Keep real signals/processes in integration/E2E tests. Run `pnpm test:ci` (and `pnpm release` prior to committing) before finishing changes.

## Submission and Release

- **Git tag format**: All Git tags MUST follow the `MAJOR.MINOR` format (e.g., `0.1`, `0.2`, `1.0` — no `v` prefix and no patch segment).
- **Package version convention**: Every `package.json` in the monorepo (root and `packages/*`) MUST have its `version` synced to `MAJOR.MINOR.LAST_COMMIT_DATE` (e.g., `0.1.261205`), where `MAJOR.MINOR` comes from the latest reachable Git tag and `PATCH` is the `YYMMDD` date of the latest commit (`git log -1 --format=%cd --date=format:%y%m%d`). Never hand-edit package versions.
- **Pre-commit release script**: Manually run `pnpm release` (`scripts/release.mjs`) before committing. It validates the Git tag format, runs `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, and synchronizes `version` across all workspace `package.json` files (use `pnpm release --dry-run` to verify without writing).
- **New release preparation**: `pnpm release --prepare MAJOR.MINOR` runs the same gates and syncs an upcoming version without creating or moving tags. Commit the verified result, then create that new annotated tag on the release commit. The tag must be newer and unused; subsequent ordinary releases again derive from reachable tags. Recheck the commit-date suffix if the preparation crosses midnight.
- Update documentation (including `RELEASE_NOTE.md` at milestone checkpoints) and create a Git commit after each completed, verifiable milestone. Stage only the files involved in the current change; do not commit `.env`, `node_modules`, tarballs, temporary logs, or other transient artifacts.
