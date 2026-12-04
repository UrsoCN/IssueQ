# AGENTS.md

This file provides guidance to agents when working with code in this repository.

## Project Overview

IssueQ is a local-first, cross-harness, asynchronous out-of-order multi-agent execution engine for Coding Agents. Its core principle is **Agent handles intelligent decisions; deterministic code enforces state, scheduling, isolation, and integration**.

Refer to `DESIGN.md` for the full architecture specification, `TODO.md` for current milestone progress, and `docs/面向Coding_Agent的异步乱序多Agent执行引擎.md` for the original conceptual design.

## Current Status (Phase 0 Pre-Demo Scaffold)

The repository currently provides the **Phase 0 runnable vertical slice** (5 TypeScript workspace packages + 3 initial `SKILL.md` guides, 4 Vitest suites). It is an active pre-demo scaffold — keep these known boundaries and WIP gaps in mind before assuming a feature exists:

- **Implemented**: Zod protocol schemas & envelopes (`@issueq/protocol`), SQLite WAL EventStore + versioned migrations + 3 orthogonal state machines (`@issueq/core`), `execFile`-based Git helpers & `WorktreeManager` (`@issueq/git`), Unix-socket JSON-RPC `SupervisorDaemon` + `DaemonClient` + `MockAdapter` / `ShellAdapter` (`@issueq/runtime`), Commander CLI with auto-started detached daemon (`@issueq/cli`), and 3 starter skills (`skills/`).
- **Still in progress for Phase 0 DoD** (see `TODO.md` Milestone 0):
  - `SupervisorDaemon.spawnRun` and `submitQa` do not yet automatically drive `Task` / `QARun` state transitions or capture newly created Git commits back to `task.headCommit`.
  - `CliAgentAdapter`, `run wait`, worker lease/heartbeat & `SIGKILL` escalation, `TIMEOUT` status reporting, daemon singleton locking, and CLI end-to-end tests are not implemented yet.
  - CLI `task create`, `task update`, and `event read --cursor` currently open SQLite directly rather than routing writes through `SupervisorDaemon` (read-only queries open SQLite with `{ readonly: true }`).

## Common Commands

Requires Node.js >= 22 and pnpm (managed via `pnpm-workspace.yaml`, with `allowBuilds` enabled for `better-sqlite3` and `esbuild`).

```bash
pnpm install              # Install dependencies and build native modules
pnpm build                # Compile all packages via TypeScript project references
pnpm typecheck            # Type-check all packages without emitting
pnpm test                 # Run all Vitest suites
pnpm clean                # Remove tsbuildinfo and build outputs
pnpm issueq --help        # Run the built CLI binary (node packages/cli/dist/bin.js)
```

> Note: Do **not** insert `--` between `pnpm issueq` and flags — pnpm passes `--` through to `node packages/cli/dist/bin.js`, causing Commander to reject it.

Run a single test file or test case:

```bash
pnpm vitest run packages/core/test/core.test.ts
pnpm vitest run -t "spawns async mock worker"
```

**Important:** Workspace package `exports` resolve to `./dist/index.js`. Always run `pnpm build` after editing source files before running `pnpm test` or invoking `pnpm issueq`.

## High-Level Architecture

The repository is a strict-ESM TypeScript monorepo (`moduleResolution: "NodeNext"` — relative imports **must** include `.js` extensions; `strict: true`; `noUncheckedIndexedAccess: true`). Packages follow a strict downward dependency graph designed so CLI, and future `packages/mcp` / `packages/dsh-plugin` adapters, remain thin transports over the same core and daemon:

```text
packages/cli (and future mcp / dsh-plugin)
  ├── packages/runtime   (SupervisorDaemon, DaemonClient, Unix socket JSON-RPC, AgentAdapters)
  │     ├── packages/core  (IssueQService, SQLite EventStore, State Machines)
  │     └── packages/git   (execFile git helpers, WorktreeManager)
  ├── packages/core      (currently used directly for init, read-only queries, Phase 0 task CRUD)
  ├── packages/git       (repo root & HEAD detection in CLI/launcher)
  └── packages/protocol  (Zod schemas, error/exit codes, envelopes, RPC types)
```

### Package Boundaries & Key Mechanics

- **`@issueq/protocol`** (`packages/protocol/src/`): Single source of truth for Zod schemas (`schemas.ts`), domain enums (`enums.ts`: `TaskStatus`, `AgentRunStatus`, `QARunStatus`, `AgentRole`, `DependencyStage`, `ReadPolicy`, `EventType`, `ErrorCode`), `IssueQError` / `toIssueQError`, CLI exit-code mapping (`ERROR_EXIT_CODE`), JSON response envelopes (`okEnvelope` / `errEnvelope`), and JSON-RPC 2.0 frames (`envelope.ts`). Keep IO out of this package and keep Zod encapsulated here so callers/transports share one contract.
- **`@issueq/core`** (`packages/core/src/`):
  - Persistence (`db.ts`) uses synchronous `better-sqlite3` in WAL mode with `foreign_keys = ON`, `busy_timeout = 5000`, and ordered SQL migrations (`MIGRATIONS` array; currently `001_phase0_init` with `events`, `tasks`, `task_dependencies`, `agent_runs`, `qa_runs`, `event_cursors`).
  - **Atomic Event Sourcing + Projection** (`service.ts`, `event-store.ts`): Every state mutation in `IssueQService` runs inside a single synchronous `db.transaction(...)` that appends to `events` (`EventStore`, supporting `idempotency_key` and named `event_cursors`) and updates the projection tables.
  - **Three orthogonal state machines** (`state-machine.ts`): `Task`, `AgentRun`, and `QARun` have independent transition tables enforced via `assert*Transition`. Phase 0/1 tasks may take the shortcut `READY -> ACTION_READY -> EXECUTING`; Phase 2+ expands through `PREPARING -> PREPARED -> WAITING_DEPENDENCY -> VALIDATING`.
  - Never spawn subprocesses, open sockets, or parse CLI arguments in `@issueq/core`.
- **`@issueq/git`** (`packages/git/src/`): Wraps Git via `execFile("git", ...)` (`git.ts`, no shell interpolation) and manages isolated per-run worktrees under `.issueq/worktrees/` via `WorktreeManager` (`worktree.ts`). Do not put task state-machine logic here.
- **`@issueq/runtime`** (`packages/runtime/src/`):
  - **Daemon + Thin Client process model** (`supervisor.ts`, `rpc.ts`): `SupervisorDaemon` is the long-lived process per repository, listening on `.issueq/supervisor.sock` with newline-delimited JSON-RPC 2.0 and recording `.issueq/supervisor.pid`. Client exit never terminates running workers.
  - On startup, `SupervisorDaemon` runs orphan recovery (`recoverOrphanRuns`) for non-terminal `AgentRun` rows left behind by prior crashes.
  - Async RPCs (`run.spawn`, `qa.submit`) return immediately once the worker starts; completion callbacks asynchronously transition run state and append events.
  - Worker execution is abstracted behind `AgentAdapter` / `AdapterRegistry` (`adapter.ts`, handle-based `start(req) -> AgentRunHandle` with `MockAdapter` for deterministic tests and `ShellAdapter` for shell/CI commands).
- **`@issueq/cli`** (`packages/cli/src/`): Thin Commander wrapper (`index.ts`, `bin.ts`, `daemon-launcher.ts`, `output.ts`) over `IssueQService` and `DaemonClient` (auto-spawning a detached `issueq daemon run` when invoking async daemon commands). Outputs structured JSON envelopes whenever `--json`, `ISSUEQ_OUTPUT=json`, or non-TTY stdout is detected. Never embed state-machine transitions, raw SQL, or Git commands inside CLI handlers.
- **`skills/`**: Cross-harness `SKILL.md` workflow instructions (`issueq-planner`, `issueq-worker`, `issueq-review`) that teach agents how to invoke the CLI and respect role boundaries.

### Per-Repository State Layout

Running `issueq init` creates `.issueq/` (gitignored) in the target repository root (`packages/core/src/paths.ts`):
`config.json`, `issueq.db`, `supervisor.pid`, `supervisor.sock`, `worktrees/`, `artifacts/`, and `logs/`.

## Development Conventions

- **Schema-first changes**: When adding a command, RPC method, or event, start in `@issueq/protocol` (enums + Zod input/output schemas), then implement atomic persistence in `@issueq/core`, wire RPC handling in `SupervisorDaemon` (`@issueq/runtime`), and finally expose the thin command in `@issueq/cli`.
- **Append-only SQL migrations**: Never modify an existing entry in `MIGRATIONS` (`packages/core/src/db.ts`); always append a new numbered migration version.
- **No shell-interpolated Git calls**: Always route Git commands through `runGit` (`execFile("git", args)`) in `@issueq/git`.
- **Test hygiene**: Create isolated temporary directories/Git repos under `os.tmpdir()` and remove them in `afterEach`. Remember to run `pnpm build && pnpm typecheck && pnpm test` before finishing changes.

## Submission and Release

- Update documentation and create a Git commit after each completed, verifiable milestone. Stage only the files involved in the current change; do not commit `.env`, `node_modules`, tarballs, temporary logs, or other transient artifacts.
