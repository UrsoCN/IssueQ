import fs from "node:fs";
import { Command } from "commander";
import {
  IssueQService,
  IssueQueue,
  ResourceScoreboard,
  isTerminalAgentRunStatus,
  resolveActiveSocketPath,
} from "@issueq/core";
import {
  captureGitFileHashes,
  getHeadCommit,
  isGitRepo,
} from "@issueq/git";
import {
  AgentRoleSchema,
  ArtifactKindSchema,
  ArtifactStatusSchema,
  DependencyStageSchema,
  IssueQError,
  IntegrationRequestInputSchema,
  IntegrationApproveInputSchema,
  IntegrationListInputSchema,
  RunWaitInputSchema,
  TaskStatusSchema,
  TaskAutomationInputSchema,
  TaskRedoInputSchema,
  WorkflowMetricsInputSchema,
  type AgentRunRecord,
  type IntegrationRecord,
  type ArtifactRecord,
  type DaemonStatusOutput,
  type EventReadOutput,
  type QARunRecord,
  type QaSubmitOutput,
  type SchedulerStateOutput,
  type SchedulerTickOutput,
  type SnapshotRecord,
  type TaskDependencyCheckOutput,
  type TaskDependencyRecord,
  type TaskRecord,
  type TaskValidationOutput,
  type WorkflowInitOutput,
  type WorkflowStatusOutput,
} from "@issueq/protocol";
import { DaemonClient, SupervisorDaemon, getStorageStatus, refreshWorktreeAccounting } from "@issueq/runtime";
import {
  detectWorkspaceRoot,
  ensureDaemonRunning,
  getRunningDaemonClient,
} from "./daemon-launcher.js";
import { printError, printSuccess, type OutputOptions } from "./output.js";

function readCliVersion(): string {
  try {
    const raw = fs.readFileSync(
      new URL("../package.json", import.meta.url),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function collectList(value: string, prev: string[]): string[] {
  return [...prev, value];
}

export function createProgram(): Command {
  const program = new Command();
  program
    .name("issueq")
    .description(
      "Asynchronous out-of-order multi-agent execution engine for Coding Agents",
    )
    .version(readCliVersion())
    .option("--json", "Output structured JSON envelope")
    .option("--cwd <dir>", "Target workspace directory");

  const getGlobalOpts = () =>
    program.opts<{ json?: boolean; cwd?: string }>();

  const runAction = <TArgs extends unknown[]>(
    fn: (...args: TArgs) => Promise<void>,
  ) => {
    return async (...args: TArgs) => {
      const opts: OutputOptions = { json: getGlobalOpts().json };
      try {
        await fn(...args);
      } catch (err) {
        const exitCode = printError(err, opts);
        process.exitCode = exitCode;
      }
    };
  };

  // --- issueq init ---
  program
    .command("init")
    .description("Initialize IssueQ workspace (.issueq/) in the current repository")
    .option("--force", "Overwrite existing config.json", false)
    .action(
      runAction(async (cmdOpts: { force: boolean }) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const headCommit = (await isGitRepo(repoRoot))
          ? await getHeadCommit(repoRoot)
          : null;
        const { service, alreadyInitialized } = IssueQService.initWorkspace(
          repoRoot,
          { headCommit, force: cmdOpts.force },
        );
        const output: WorkflowInitOutput = {
          repoRoot: service.paths.repoRoot,
          stateDir: service.paths.stateDir,
          dbPath: service.paths.dbPath,
          headCommit,
          alreadyInitialized,
        };
        service.close();
        printSuccess(output, globals, (d) =>
          d.alreadyInitialized
            ? `IssueQ already initialized at ${d.stateDir}`
            : `Initialized IssueQ workspace at ${d.stateDir}`,
        );
      }),
    );

  const config = program.command("config").description("Validate configuration and show effective settings");
  for (const name of ["validate", "show"] as const) {
    config.command(name).action(runAction(async () => {
      const globals = getGlobalOpts();
      const repoRoot = await detectWorkspaceRoot(globals.cwd);
      const client = await getRunningDaemonClient(repoRoot);
      if (client) { printSuccess(await client.call(`config.${name}`), globals); return; }
      const service = IssueQService.open(repoRoot, { readonly: true });
      try {
        service.readConfig();
        printSuccess(name === "show" ? service.getConfigStatus() : { valid: true }, globals);
      } finally { service.close(); }
    }));
  }

  program.command("metrics").description("Query durable workflow timing, reported usage, reuse and observed resource peaks")
    .option("--task <id>", "Filter task/run measurements (resource samples remain repository-wide)")
    .action(runAction(async (options: { task?: string }) => {
      const globals = getGlobalOpts(); const repoRoot = await detectWorkspaceRoot(globals.cwd);
      const input = WorkflowMetricsInputSchema.parse({ taskId: options.task });
      const client = await getRunningDaemonClient(repoRoot);
      if (client) { printSuccess(await client.call("workflow.metrics", input), globals); return; }
      const service = IssueQService.open(repoRoot, { readonly: true });
      try { printSuccess(service.metrics.query(input), globals); } finally { service.close(); }
    }));

  // --- issueq status ---
  program.command("gc").description("Preview expired managed worktrees and refs; --apply deletes eligible resources")
    .option("--apply", "Apply the retention plan", false)
    .action(runAction(async (options: { apply: boolean }) => {
      const globals = getGlobalOpts();
      const repoRoot = await detectWorkspaceRoot(globals.cwd);
      const client = await ensureDaemonRunning(repoRoot);
      printSuccess(await client.call("gc", { apply: options.apply }), globals);
    }));

  program
    .command("status")
    .description(
      "Show overall IssueQ status (scheduler queue, active workers, scoreboard, completion buffer)",
    )
    .option("-l, --limit <n>", "Max completion buffer entries", (v) => Number(v), 50)
    .action(
      runAction(async (cmdOpts: { limit: number }) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const socketPath = resolveActiveSocketPath(repoRoot);
        const client = await getRunningDaemonClient(repoRoot);

        let status: WorkflowStatusOutput;
        if (client) {
          status = await client.call<WorkflowStatusOutput>("workflow.status");
          if (status.completionBuffer.length > cmdOpts.limit) {
            status = {
              ...status,
              completionBuffer: status.completionBuffer.slice(0, cmdOpts.limit),
            };
          }
        } else {
          const service = IssueQService.open(repoRoot, { readonly: true });
          try {
            const cfg = service.loadConfig();
            const activeRuns = service.listActiveRuns();
            const scoreboard = new ResourceScoreboard({
              concurrency: cfg.concurrency,
              maxWorktrees: cfg.maxWorktrees,
            });
            scoreboard.syncFromActiveRuns(activeRuns, service.paths.repoRoot);
            refreshWorktreeAccounting(service, scoreboard);
            status = {
              integrations: service.integrations.list(),
              automation: service.getTaskAutomationStatus(),
              diagnostics: service.listDiagnostics(),
              dependencyBlockers: service.getDependencyBlockers({ requireQaForDependencies: cfg.scheduler.requireQaForDependencies }),
              storage: await getStorageStatus(service),
              daemon: {
                running: false,
                pid: null,
                socketPath,
                startedAt: null,
                activeRuns: activeRuns.length,
              },
              scheduler: {
                enabled: cfg.scheduler.enabled,
                running: false,
                tickIntervalMs: cfg.scheduler.tickIntervalMs,
                lastTickAt: null,
                dispatchedCount: 0,
                lastProcessedSeq: 0,
              },
              scoreboard: scoreboard.getSnapshot(),
              queue: IssueQueue.build(service),
              activeRuns,
              completionBuffer: service.listCompletionBuffer({
                limit: cmdOpts.limit,
              }),
              taskCounts: service.getTaskStatusCounts(),
            };
          } finally {
            service.close();
          }
        }

        printSuccess(status, globals, (s) => {
          const lines: string[] = [];
          lines.push(
            `Daemon: ${s.daemon.running ? `RUNNING (pid=${s.daemon.pid})` : "STOPPED"} | Scheduler: ${s.scheduler.running ? "RUNNING" : "PAUSED"} (dispatched=${s.scheduler.dispatchedCount})`,
          );
          lines.push(
            `Scoreboard: coding=${s.scoreboard.roles.coding.active}/${s.scoreboard.roles.coding.limit} qa=${s.scoreboard.roles.qa.active}/${s.scoreboard.roles.qa.limit} repair=${s.scoreboard.roles.repair.active}/${s.scoreboard.roles.repair.limit} worktrees=${s.scoreboard.worktrees.active}/${s.scoreboard.worktrees.limit}${s.scoreboard.backpressured ? ` [BACKPRESSURE: ${s.scoreboard.backpressureReasons.join(", ")}]` : ""}`,
          );
          const countSummary = Object.entries(s.taskCounts)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ");
          lines.push(`Tasks: ${countSummary || "(none)"}`);
          lines.push(`Disk: worktrees=${s.storage.actualWorktrees} retained=${s.storage.retainedWorktrees} bytes=${s.storage.worktreeBytes} artifacts=${s.storage.artifactBytes} bytes`);
          for (const diagnostic of s.diagnostics) lines.push(`Diagnostic ${diagnostic.createdAt} ${diagnostic.stage} ${diagnostic.taskId ?? "-"}/${diagnostic.runId ?? "-"} ${diagnostic.code}: ${diagnostic.message}`);
          for (const blocked of s.dependencyBlockers) lines.push(`Blocked ${blocked.taskId}: ${blocked.blockingReasons.map(reason => `${reason.taskId}:${reason.reason}${reason.requiredArtifactType ? `(${reason.requiredArtifactType})` : ""}`).join(", ")}`);

          lines.push(`\nIssue Queue (${s.queue.length}):`);
          if (s.queue.length === 0) {
            lines.push("  (empty)");
          } else {
            for (const item of s.queue) {
              lines.push(
                `  ${item.taskId}\tscore=${item.score}\tfanout=${item.downstreamFanout}\tprio=${item.basePriority}\t${item.title}`,
              );
            }
          }

          lines.push(`\nActive Workers (${s.activeRuns.length}):`);
          if (s.activeRuns.length === 0) {
            lines.push("  (none)");
          } else {
            for (const run of s.activeRuns) {
              lines.push(
                `  ${run.id}\t${run.role}\t${run.status}\ttask=${run.taskId}\tadapter=${run.adapter}`,
              );
            }
          }

          lines.push(`\nCompletion Buffer (${s.completionBuffer.length}):`);
          if (s.completionBuffer.length === 0) {
            lines.push("  (empty)");
          } else {
            for (const c of s.completionBuffer) {
              lines.push(
                `  ${c.taskId}\trun=${c.runId}\tcommit=${c.outputCommit.slice(0, 10)}\tqa=${c.qaStatus}\tcompletedAt=${c.completedAt}`,
              );
            }
          }

          return lines.join("\n");
        });
      }),
    );

  // --- issueq daemon ---
  const daemon = program
    .command("daemon")
    .description("Manage background Supervisor daemon");

  daemon
    .command("run")
    .description("Run Supervisor daemon in the foreground")
    .action(
      runAction(async () => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const supervisor = new SupervisorDaemon({ repoRoot });
        try {
          await supervisor.start();
        } catch (err) {
          await supervisor.stop().catch(() => {});
          throw err;
        }

        const shutdown = () => {
          void supervisor.stop().finally(() => process.exit(0));
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);
      }),
    );

  daemon
    .command("start")
    .description("Start Supervisor daemon in the background")
    .action(
      runAction(async () => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const client = await ensureDaemonRunning(repoRoot);
        const status = await client.call<DaemonStatusOutput>("daemon.status");
        printSuccess(status, globals, (s) =>
          `Supervisor running (pid=${s.pid}, socket=${s.socketPath})`,
        );
      }),
    );

  daemon
    .command("status")
    .description("Check Supervisor daemon status")
    .action(
      runAction(async () => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const socketPath = resolveActiveSocketPath(repoRoot);
        const client = new DaemonClient(socketPath);
        let status: DaemonStatusOutput;
        if (await client.isReachable()) {
          status = await client.call<DaemonStatusOutput>("daemon.status");
        } else {
          status = {
            running: false,
            pid: null,
            socketPath,
            startedAt: null,
            activeRuns: 0,
          };
        }
        printSuccess(status, globals, (s) =>
          s.running
            ? `RUNNING (pid=${s.pid}, activeRuns=${s.activeRuns})`
            : `STOPPED (socket=${s.socketPath})`,
        );
      }),
    );

  daemon
    .command("stop")
    .description("Stop running Supervisor daemon")
    .action(
      runAction(async () => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const client = await getRunningDaemonClient(repoRoot);
        if (!client) {
          printSuccess(
            { stopped: true, wasRunning: false },
            globals,
            () => "Daemon is not running",
          );
          return;
        }
        await client.call("daemon.stop");
        printSuccess(
          { stopped: true, wasRunning: true },
          globals,
          () => "Daemon stop requested",
        );
      }),
    );

  // --- issueq task ---
  const task = program.command("task").description("Manage tasks");

  task
    .command("create")
    .description("Create a new task")
    .requiredOption("-t, --title <title>", "Task title")
    .option("-d, --description <desc>", "Task description", "")
    .option("-p, --priority <n>", "Priority 0-100", (v) => Number(v), 50)
    .option("--id <id>", "Custom task ID")
    .option("--backlog", "Start task in BACKLOG instead of READY", false)
    .option("--no-speculative", "Disallow speculative preparation")
    .option("-c, --criteria <item>", "Acceptance criteria (repeatable)", collectList, [])
    .action(
      runAction(
        async (cmdOpts: {
          title: string;
          description: string;
          priority: number;
          id?: string;
          backlog: boolean;
          speculative: boolean;
          criteria: string[];
        }) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const payload = {
            id: cmdOpts.id,
            title: cmdOpts.title,
            description: cmdOpts.description,
            priority: cmdOpts.priority,
            speculativeAllowed: cmdOpts.speculative,
            acceptanceCriteria: cmdOpts.criteria,
            initialStatus: cmdOpts.backlog ? ("BACKLOG" as const) : ("READY" as const),
          };

          const client = await getRunningDaemonClient(repoRoot);
          let created: TaskRecord;
          if (client) {
            created = await client.call<TaskRecord>("task.create", payload);
          } else {
            const service = IssueQService.open(repoRoot);
            try {
              created = service.createTask(payload);
            } finally {
              service.close();
            }
          }
          printSuccess(created, globals, (t) => `${t.id} [${t.status}] ${t.title}`);
        },
      ),
    );

  task
    .command("list")
    .description("List tasks")
    .option("-s, --status <status>", "Filter by task status")
    .option("-l, --limit <n>", "Max results", (v) => Number(v), 100)
    .action(
      runAction(async (cmdOpts: { status?: string; limit: number }) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const tasks = service.listTasks({
            status: cmdOpts.status
              ? TaskStatusSchema.parse(cmdOpts.status)
              : undefined,
            limit: cmdOpts.limit,
          });
          printSuccess(tasks, globals, (list: TaskRecord[]) =>
            list.length === 0
              ? "No tasks found."
              : list
                  .map((t) => `${t.id}\t${t.status}\tp=${t.priority}\t${t.title}`)
                  .join("\n"),
          );
        } finally {
          service.close();
        }
      }),
    );

  task
    .command("get")
    .argument("<taskId>", "Task ID")
    .description("Get task details")
    .action(
      runAction(async (taskId: string) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const record = service.getTask(taskId);
          printSuccess(record, globals);
        } finally {
          service.close();
        }
      }),
    );

  task
    .command("update")
    .argument("<taskId>", "Task ID")
    .description("Update task fields or transition status")
    .option("-s, --status <status>", "New task status")
    .option("-t, --title <title>", "New title")
    .option("-p, --priority <n>", "New priority", (v) => Number(v))
    .action(
      runAction(
        async (
          taskId: string,
          cmdOpts: { status?: string; title?: string; priority?: number },
        ) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const payload = {
            taskId,
            status: cmdOpts.status
              ? TaskStatusSchema.parse(cmdOpts.status)
              : undefined,
            title: cmdOpts.title,
            priority: cmdOpts.priority,
          };

          const client = await getRunningDaemonClient(repoRoot);
          let updated: TaskRecord;
          if (client) {
            updated = await client.call<TaskRecord>("task.update", payload);
          } else {
            const service = IssueQService.open(repoRoot);
            try {
              updated = service.updateTask(payload);
            } finally {
              service.close();
            }
          }
          printSuccess(updated, globals, (t) => `${t.id} [${t.status}] ${t.title}`);
        },
      ),
    );

  task.command("redo")
    .argument("<taskId>", "Task ID")
    .description("Discard a stale unintegrated result and recompute from current dependencies")
    .action(runAction(async (taskId: string) => {
      const globals = getGlobalOpts();
      const repoRoot = await detectWorkspaceRoot(globals.cwd);
      const client = await ensureDaemonRunning(repoRoot);
      printSuccess(await client.call<TaskRecord>("task.redo", TaskRedoInputSchema.parse({ taskId })), globals);
    }));

  task.command("automation")
    .argument("<taskId>", "Task ID")
    .argument("<operation>", "pause, resume or reset")
    .description("Control automatic dispatch or explicitly reset retry budgets")
    .action(runAction(async (taskId: string, operation: string) => {
      const globals = getGlobalOpts();
      const payload = TaskAutomationInputSchema.parse({ taskId, operation });
      const repoRoot = await detectWorkspaceRoot(globals.cwd);
      const client = await ensureDaemonRunning(repoRoot);
      printSuccess(await client.call<TaskRecord>("task.automation", payload), globals);
    }));

  task
    .command("prepare")
    .argument("<taskId>", "Task ID to prepare")
    .description("Spawn a read-only Preparation worker against an immutable Snapshot")
    .option("--idempotency-key <key>", "Reuse this key when retrying the same launch request")
    .option("-a, --adapter <name>", "Adapter name", "mock")
    .option("-i, --instructions <text>", "Preparation instructions", "")
    .option("--snapshot <snapshotId>", "Pin specific base snapshot ID")
    .option("--timeout <ms>", "Run timeout in milliseconds", (v) => Number(v))
    .option("--no-worktree", "Run directly in repo root instead of isolated worktree")
    .action(
      runAction(
        async (
          taskId: string,
          cmdOpts: {
            adapter: string;
            instructions: string;
            snapshot?: string;
            idempotencyKey?: string;
            timeout?: number;
            worktree: boolean;
          },
        ) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const client = await ensureDaemonRunning(repoRoot);
          const run = await client.call<AgentRunRecord>("task.prepare", {
            idempotencyKey: cmdOpts.idempotencyKey,
            taskId,
            adapter: cmdOpts.adapter,
            instructions: cmdOpts.instructions,
            ...(cmdOpts.snapshot ? { snapshotId: cmdOpts.snapshot } : {}),
            ...(cmdOpts.timeout !== undefined
              ? { timeoutMs: cmdOpts.timeout }
              : {}),
            createWorktree: cmdOpts.worktree,
          });
          printSuccess(
            run,
            globals,
            (r) =>
              `${r.id} [${r.status}] prep task=${r.taskId} snapshot=${r.baseSnapshotId ?? "none"}`,
          );
        },
      ),
    );

  task
    .command("validate")
    .argument("<taskId>", "Task ID to validate")
    .description(
      "Validate a prepared task's Read Set and boundaries against the latest Snapshot",
    )
    .option("--snapshot <snapshotId>", "Target snapshot ID (defaults to latest)")
    .action(
      runAction(
        async (taskId: string, cmdOpts: { snapshot?: string }) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const payload = {
            taskId,
            ...(cmdOpts.snapshot ? { targetSnapshotId: cmdOpts.snapshot } : {}),
          };
          const client = await getRunningDaemonClient(repoRoot);
          let result: TaskValidationOutput;
          if (client) {
            result = await client.call<TaskValidationOutput>(
              "task.validate",
              payload,
            );
          } else {
            const service = IssueQService.open(repoRoot);
            try {
              result = service.validateTaskPreparation(
                taskId,
                cmdOpts.snapshot,
              );
            } finally {
              service.close();
            }
          }
          printSuccess(
            result,
            globals,
            (v) =>
              `${v.taskId}: ${v.valid ? "VALID" : "INVALID"} (${v.previousStatus} -> ${v.nextStatus}, base=${v.baseSnapshotId}, target=${v.targetSnapshotId})`,
          );
        },
      ),
    );

  // --- issueq task dep ---
  const taskDep = task.command("dep").description("Manage task DAG dependencies");

  taskDep
    .command("add")
    .argument("<taskId>", "Downstream task ID")
    .requiredOption("--on <depId>", "Upstream dependency task ID")
    .option("--stage <stage>", "Dependency stage (prep|action|integration)", "action")
    .option("--artifact <type>", "Optional required artifact type")
    .description("Add a dependency edge (rejects cycles)")
    .action(
      runAction(
        async (
          taskId: string,
          cmdOpts: { on: string; stage: string; artifact?: string },
        ) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const payload = {
            taskId,
            dependsOnTaskId: cmdOpts.on,
            depStage: DependencyStageSchema.parse(cmdOpts.stage),
            ...(cmdOpts.artifact ? { requiredArtifactType: ArtifactKindSchema.parse(cmdOpts.artifact) } : {}),
          };

          const client = await getRunningDaemonClient(repoRoot);
          let created: TaskDependencyRecord;
          if (client) {
            created = await client.call<TaskDependencyRecord>("task.dep.add", payload);
          } else {
            const service = IssueQService.open(repoRoot);
            try {
              created = service.addTaskDependency(payload);
            } finally {
              service.close();
            }
          }
          printSuccess(
            created,
            globals,
            (d) => `${d.taskId} --[${d.depStage}]--> ${d.dependsOnTaskId}`,
          );
        },
      ),
    );

  taskDep
    .command("remove")
    .argument("<taskId>", "Downstream task ID")
    .requiredOption("--on <depId>", "Upstream dependency task ID")
    .option("--stage <stage>", "Dependency stage (prep|action|integration)")
    .description("Remove a dependency edge")
    .action(
      runAction(
        async (
          taskId: string,
          cmdOpts: { on: string; stage?: string },
        ) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const payload = {
            taskId,
            dependsOnTaskId: cmdOpts.on,
            ...(cmdOpts.stage
              ? { depStage: DependencyStageSchema.parse(cmdOpts.stage) }
              : {}),
          };

          const client = await getRunningDaemonClient(repoRoot);
          let result: {
            taskId: string;
            dependsOnTaskId: string;
            depStage: string | null;
            removed: number;
          };
          if (client) {
            result = await client.call("task.dep.remove", payload);
          } else {
            const service = IssueQService.open(repoRoot);
            try {
              result = service.removeTaskDependency(payload);
            } finally {
              service.close();
            }
          }
          printSuccess(
            result,
            globals,
            (r) =>
              `Removed ${r.removed} dependency edge(s) for ${r.taskId} -> ${r.dependsOnTaskId}`,
          );
        },
      ),
    );

  taskDep
    .command("list")
    .argument("[taskId]", "Optional task ID filter")
    .option("--stage <stage>", "Filter by stage (prep|action|integration)")
    .description("List task dependencies")
    .action(
      runAction(async (taskId: string | undefined, cmdOpts: { stage?: string }) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const deps = service.listTaskDependencies({
            taskId,
            depStage: cmdOpts.stage
              ? DependencyStageSchema.parse(cmdOpts.stage)
              : undefined,
          });
          printSuccess(deps, globals, (list: TaskDependencyRecord[]) =>
            list.length === 0
              ? "No dependencies found."
              : list
                  .map((d) => `${d.taskId} --[${d.depStage}]--> ${d.dependsOnTaskId}`)
                  .join("\n"),
          );
        } finally {
          service.close();
        }
      }),
    );

  taskDep
    .command("check")
    .argument("<taskId>", "Task ID")
    .option("--stage <stage>", "Dependency stage (prep|action|integration)", "action")
    .description("Check whether a task's dependencies are satisfied")
    .action(
      runAction(async (taskId: string, cmdOpts: { stage: string }) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const check = service.checkTaskDependencies(
            taskId,
            DependencyStageSchema.parse(cmdOpts.stage),
          );
          printSuccess(check, globals, (c: TaskDependencyCheckOutput) =>
            c.satisfied
              ? `${c.taskId} [${c.stage}] SATISFIED (${c.dependencies.length} deps)`
              : `${c.taskId} [${c.stage}] BLOCKED by: ${c.blockingTaskIds.join(", ")}`,
          );
        } finally {
          service.close();
        }
      }),
    );

  // --- issueq run ---
  const run = program.command("run").description("Manage asynchronous Agent runs");

  run
    .command("spawn")
    .description("Spawn an asynchronous worker run via Supervisor daemon")
    .option("--idempotency-key <key>", "Reuse this key when retrying the same launch request")
    .requiredOption("--task <taskId>", "Task ID")
    .option("-r, --role <role>", "Agent role", "coding")
    .option("-a, --adapter <name>", "Adapter name", "mock")
    .option("-i, --instructions <text>", "Instructions or shell command", "")
    .option("--timeout <ms>", "Run timeout in milliseconds", (v) => Number(v))
    .option("--no-worktree", "Run directly in repo root instead of isolated worktree")
    .action(
      runAction(
        async (cmdOpts: {
          task: string;
          role: string;
          idempotencyKey?: string;
          adapter: string;
          instructions: string;
          timeout?: number;
          worktree: boolean;
        }) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const client = await ensureDaemonRunning(repoRoot);
          const record = await client.call<AgentRunRecord>("run.spawn", {
            idempotencyKey: cmdOpts.idempotencyKey,
            taskId: cmdOpts.task,
            role: AgentRoleSchema.parse(cmdOpts.role),
            adapter: cmdOpts.adapter,
            instructions: cmdOpts.instructions,
            ...(cmdOpts.timeout !== undefined
              ? { timeoutMs: cmdOpts.timeout }
              : {}),
            createWorktree: cmdOpts.worktree,
          });
          printSuccess(
            record,
            globals,
            (r) => `${r.id} [${r.status}] task=${r.taskId} adapter=${r.adapter}`,
          );
        },
      ),
    );

  run
    .command("status")
    .argument("<runId>", "Run ID")
    .description("Get status of an Agent run")
    .action(
      runAction(async (runId: string) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const record = service.getRun(runId);
          printSuccess(
            record,
            globals,
            (r) => `${r.id} [${r.status}] task=${r.taskId} ${r.summary ?? ""}`.trim(),
          );
        } finally {
          service.close();
        }
      }),
    );

  run
    .command("wait")
    .argument("<runId>", "Run ID")
    .description("Block until an Agent run reaches a terminal status")
    .option("--timeout <ms>", "Maximum wait time in milliseconds", (v) => Number(v))
    .option(
      "--interval <ms>",
      "Polling interval in milliseconds",
      (v) => Number(v),
      150,
    )
    .action(
      runAction(
        async (
          runId: string,
          cmdOpts: { timeout?: number; interval: number },
        ) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const input = RunWaitInputSchema.parse({
            runId,
            ...(cmdOpts.timeout !== undefined
              ? { timeoutMs: cmdOpts.timeout }
              : {}),
            pollIntervalMs: cmdOpts.interval,
          });

          const deadline =
            input.timeoutMs !== undefined ? Date.now() + input.timeoutMs : null;

          const fetchRun = async (): Promise<AgentRunRecord> => {
            const client = await getRunningDaemonClient(repoRoot);
            if (client) {
              return client.call<AgentRunRecord>("run.status", {
                runId: input.runId,
              });
            }
            const service = IssueQService.open(repoRoot, { readonly: true });
            try {
              return service.getRun(input.runId);
            } finally {
              service.close();
            }
          };

          let record = await fetchRun();
          while (!isTerminalAgentRunStatus(record.status)) {
            if (deadline !== null && Date.now() >= deadline) {
              throw new IssueQError(
                "TIMEOUT",
                `Timed out after ${input.timeoutMs}ms waiting for run ${input.runId} (status=${record.status})`,
                { runId: input.runId, status: record.status },
              );
            }
            await new Promise((r) => setTimeout(r, input.pollIntervalMs));
            record = await fetchRun();
          }

          printSuccess(
            record,
            globals,
            (r) => `${r.id} [${r.status}] task=${r.taskId} ${r.summary ?? ""}`.trim(),
          );
        },
      ),
    );

  run
    .command("cancel")
    .argument("<runId>", "Run ID")
    .description("Cancel an active Agent run")
    .action(
      runAction(async (runId: string) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const client = await ensureDaemonRunning(repoRoot);
        const record = await client.call<AgentRunRecord>("run.cancel", { runId });
        printSuccess(record, globals, (r) => `${r.id} [${r.status}]`);
      }),
    );

  // --- issueq qa ---
  const qa = program.command("qa").description("Manage QA verification runs");

  qa.command("submit")
    .argument("<taskId>", "Task ID")
    .description("Submit a task for asynchronous QA")
    .option("--idempotency-key <key>", "Reuse this key when retrying the same launch request")
    .option("-a, --adapter <name>", "Adapter name", "mock")
    .option("-i, --instructions <text>", "QA instructions", "")
    .option("--commit <sha>", "Target commit SHA")
    .option("--timeout <ms>", "QA timeout in milliseconds", (v) => Number(v))
    .action(
      runAction(
        async (
          taskId: string,
          cmdOpts: {
            adapter: string;
            instructions: string;
            commit?: string;
            idempotencyKey?: string;
            timeout?: number;
          },
        ) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const client = await ensureDaemonRunning(repoRoot);
          const result = await client.call<QaSubmitOutput>("qa.submit", {
            idempotencyKey: cmdOpts.idempotencyKey,
            taskId,
            adapter: cmdOpts.adapter,
            instructions: cmdOpts.instructions,
            targetCommit: cmdOpts.commit,
            ...(cmdOpts.timeout !== undefined
              ? { timeoutMs: cmdOpts.timeout }
              : {}),
          });
          printSuccess(
            result,
            globals,
            (res) =>
              `${res.qaRun.id} [${res.qaRun.status}] task=${res.qaRun.taskId} agentRun=${res.agentRun.id}`,
          );
        },
      ),
    );

  qa.command("status")
    .argument("<qaRunId>", "QA Run ID")
    .description("Get status of a QA run")
    .action(
      runAction(async (qaRunId: string) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const record = service.getQARun(qaRunId);
          printSuccess(
            record,
            globals,
            (q) =>
              `${q.id} [${q.status}] task=${q.taskId} commit=${q.targetCommit} ${q.summary ?? ""}`.trim(),
          );
        } finally {
          service.close();
        }
      }),
    );

  qa.command("list")
    .description("List QA verification runs")
    .option("--task <taskId>", "Filter by task ID")
    .option("-l, --limit <n>", "Max results", (v) => Number(v), 50)
    .action(
      runAction(async (cmdOpts: { task?: string; limit: number }) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const runs = service.listQARuns({
            taskId: cmdOpts.task,
            limit: cmdOpts.limit,
          });
          printSuccess(runs, globals, (list: QARunRecord[]) =>
            list.length === 0
              ? "No QA runs found."
              : list
                  .map(
                    (q) =>
                      `${q.id}\t${q.status}\t${q.taskId}\t${q.targetCommit.slice(0, 10)}`,
                  )
                  .join("\n"),
          );
        } finally {
          service.close();
        }
      }),
    );

  // --- issueq integration ---
  const integration = program.command("integration").description("Build, validate, approve and deliver isolated merge candidates");
  integration.command("request").argument("<taskId>")
    .option("--target <ref>", "Full local branch ref (default from integration config)")
    .option("--ci-command <json>", "Explicit CI argv as a JSON array, e.g. '[\"pnpm\",\"test\"]'")
    .option("--idempotency-key <key>", "Replay the original request")
    .action(runAction(async (taskId: string, options: { target?: string; ciCommand?: string; idempotencyKey?: string }) => {
      const globals = getGlobalOpts();
      let ciCommand: unknown;
      if (options.ciCommand !== undefined) {
        try { ciCommand = JSON.parse(options.ciCommand); }
        catch { throw new IssueQError("INVALID_INPUT", "CI command must be a JSON argv array"); }
      }
      const input = IntegrationRequestInputSchema.parse({ taskId, targetRef: options.target, ciCommand, idempotencyKey: options.idempotencyKey });
      const client = await ensureDaemonRunning(await detectWorkspaceRoot(globals.cwd));
      printSuccess(await client.call<IntegrationRecord>("integration.request", input), globals, record => `${record.id} [${record.status}] source=${record.sourceCommit} target=${record.targetRef}`);
    }));
  integration.command("status").argument("<integrationId>")
    .action(runAction(async (integrationId: string) => {
      const globals = getGlobalOpts();
      const service = IssueQService.open(await detectWorkspaceRoot(globals.cwd), { readonly: true });
      try { printSuccess(service.integrations.get(integrationId), globals); }
      finally { service.close(); }
    }));
  integration.command("list").option("--task <taskId>").option("--target <ref>").option("--status <status>")
    .option("-l, --limit <n>", "Max results", Number, 50)
    .action(runAction(async (options: { task?: string; target?: string; status?: string; limit: number }) => {
      const globals = getGlobalOpts();
      const input = IntegrationListInputSchema.parse({ taskId: options.task, targetRef: options.target, status: options.status, limit: options.limit });
      const service = IssueQService.open(await detectWorkspaceRoot(globals.cwd), { readonly: true });
      try { printSuccess(service.integrations.list(input), globals); }
      finally { service.close(); }
    }));
  integration.command("approve").argument("<integrationId>")
    .requiredOption("--candidate <commit>", "Exact validated candidate commit")
    .requiredOption("--validation <validationId>", "Successful immutable CI result")
    .requiredOption("--approver <name>", "Explicit approval identity (audit label, not authentication)")
    .action(runAction(async (integrationId: string, options: { candidate: string; validation: string; approver: string }) => {
      const globals = getGlobalOpts();
      const input = IntegrationApproveInputSchema.parse({ integrationId, candidateCommit: options.candidate, validationId: options.validation, approver: options.approver });
      const client = await ensureDaemonRunning(await detectWorkspaceRoot(globals.cwd));
      printSuccess(await client.call<IntegrationRecord>("integration.approve", input), globals);
    }));

  // --- issueq scheduler ---
  const scheduler = program
    .command("scheduler")
    .description("Control the out-of-order task SchedulerLoop");

  scheduler
    .command("start")
    .description("Start automatic out-of-order task scheduling in Supervisor")
    .action(
      runAction(async () => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const client = await ensureDaemonRunning(repoRoot);
        const state = await client.call<SchedulerStateOutput>("scheduler.start");
        printSuccess(
          state,
          globals,
          (s) =>
            `Scheduler RUNNING (tick=${s.tickIntervalMs}ms, dispatched=${s.dispatchedCount})`,
        );
      }),
    );

  scheduler
    .command("pause")
    .description("Pause automatic out-of-order task scheduling in Supervisor")
    .action(
      runAction(async () => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const client = await ensureDaemonRunning(repoRoot);
        const state = await client.call<SchedulerStateOutput>("scheduler.pause");
        printSuccess(
          state,
          globals,
          (s) => `Scheduler PAUSED (dispatched=${s.dispatchedCount})`,
        );
      }),
    );

  scheduler
    .command("tick")
    .description("Trigger one immediate scheduler evaluation and dispatch pass")
    .action(
      runAction(async () => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const client = await ensureDaemonRunning(repoRoot);
        const res = await client.call<SchedulerTickOutput>("scheduler.tick");
        printSuccess(
          res,
          globals,
          (r) =>
            `Scheduler tick completed: dispatched ${r.dispatched.length} run(s) (total=${r.state.dispatchedCount})`,
        );
      }),
    );

  scheduler
    .command("status")
    .description("Show SchedulerLoop status")
    .action(
      runAction(async () => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const client = await getRunningDaemonClient(repoRoot);
        let state: SchedulerStateOutput;
        if (client) {
          state = await client.call<SchedulerStateOutput>("scheduler.status");
        } else {
          const service = IssueQService.open(repoRoot, { readonly: true });
          try {
            const cfg = service.loadConfig();
            state = {
              enabled: cfg.scheduler.enabled,
              running: false,
              tickIntervalMs: cfg.scheduler.tickIntervalMs,
              lastTickAt: null,
              dispatchedCount: 0,
              lastProcessedSeq: 0,
            };
          } finally {
            service.close();
          }
        }
        printSuccess(
          state,
          globals,
          (s) =>
            `${s.running ? "RUNNING" : "PAUSED"} (enabled=${s.enabled}, tick=${s.tickIntervalMs}ms, dispatched=${s.dispatchedCount})`,
        );
      }),
    );

  // --- issueq snapshot ---
  const snapshot = program
    .command("snapshot")
    .description("Manage RCU-inspired immutable repository snapshots");

  snapshot
    .command("create")
    .description("Create an immutable snapshot from a Git commit (defaults to HEAD)")
    .option("--commit <sha>", "Git commit SHA or ref")
    .action(
      runAction(async (cmdOpts: { commit?: string }) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const gitRepo = await isGitRepo(repoRoot);
        const gitCommit =
          cmdOpts.commit ??
          (gitRepo ? await getHeadCommit(repoRoot) : null) ??
          "HEAD";
        const files = gitRepo
          ? await captureGitFileHashes(repoRoot, gitCommit).catch(() => ({}))
          : {};

        const client = await getRunningDaemonClient(repoRoot);
        let created: SnapshotRecord;
        if (client) {
          created = await client.call<SnapshotRecord>("snapshot.create", {
            gitCommit,
            files,
          });
        } else {
          const service = IssueQService.open(repoRoot);
          try {
            created = service.createSnapshot({ gitCommit, files });
          } finally {
            service.close();
          }
        }
        printSuccess(
          created,
          globals,
          (s) =>
            `${s.id}\tcommit=${s.gitCommit.slice(0, 10)}\tfiles=${Object.keys(s.manifest.files).length}\trefs=${s.refCount}`,
        );
      }),
    );

  snapshot
    .command("get")
    .argument("<snapshotId>", "Snapshot ID")
    .description("Get details of an immutable snapshot")
    .action(
      runAction(async (snapshotId: string) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const snap = service.getSnapshot(snapshotId);
          printSuccess(snap, globals);
        } finally {
          service.close();
        }
      }),
    );

  snapshot
    .command("list")
    .description("List snapshots newest first")
    .option("-l, --limit <n>", "Max results", (v) => Number(v), 20)
    .action(
      runAction(async (cmdOpts: { limit: number }) => {
        const globals = getGlobalOpts();
        const repoRoot = await detectWorkspaceRoot(globals.cwd);
        const service = IssueQService.open(repoRoot, { readonly: true });
        try {
          const list = service.listSnapshots(cmdOpts.limit);
          printSuccess(list, globals, (snaps: SnapshotRecord[]) =>
            snaps.length === 0
              ? "No snapshots found."
              : snaps
                  .map(
                    (s) =>
                      `${s.id}\tcommit=${s.gitCommit.slice(0, 10)}\tfiles=${Object.keys(s.manifest.files).length}\trefs=${s.refCount}\tgc=${s.gcEligible}`,
                  )
                  .join("\n"),
          );
        } finally {
          service.close();
        }
      }),
    );

  // --- issueq artifact ---
  const artifact = program
    .command("artifact")
    .description("Register and list cognitive/engineering artifacts");

  artifact
    .command("register")
    .description("Register an artifact produced for a task")
    .requiredOption("--task <taskId>", "Task ID")
    .requiredOption(
      "--kind <kind>",
      "Artifact kind (analysis|plan|contract|draft|qa_report)",
    )
    .requiredOption("--path <contentPath>", "Path to artifact file")
    .option("--snapshot <snapshotId>", "Base snapshot ID")
    .option(
      "--status <status>",
      "Artifact status (VALID|NEEDS_VALIDATION|INVALID|DISCARDED)",
      "VALID",
    )
    .action(
      runAction(
        async (cmdOpts: {
          task: string;
          kind: string;
          path: string;
          snapshot?: string;
          status: string;
        }) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const payload = {
            taskId: cmdOpts.task,
            kind: ArtifactKindSchema.parse(cmdOpts.kind),
            contentPath: cmdOpts.path,
            ...(cmdOpts.snapshot ? { snapshotId: cmdOpts.snapshot } : {}),
            status: ArtifactStatusSchema.parse(cmdOpts.status),
          };
          const client = await getRunningDaemonClient(repoRoot);
          let created: ArtifactRecord;
          if (client) {
            created = await client.call<ArtifactRecord>("artifact.register", payload);
          } else {
            const service = IssueQService.open(repoRoot);
            try {
              created = service.registerArtifact(payload);
            } finally {
              service.close();
            }
          }
          printSuccess(
            created,
            globals,
            (a) => `${a.id} [${a.status}] task=${a.taskId} kind=${a.kind} path=${a.contentPath}`,
          );
        },
      ),
    );

  artifact
    .command("list")
    .description("List registered artifacts")
    .option("--task <taskId>", "Filter by task ID")
    .option("--snapshot <snapshotId>", "Filter by snapshot ID")
    .option("--kind <kind>", "Filter by artifact kind")
    .option("-l, --limit <n>", "Max results", (v) => Number(v), 100)
    .action(
      runAction(
        async (cmdOpts: {
          task?: string;
          snapshot?: string;
          kind?: string;
          limit: number;
        }) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const service = IssueQService.open(repoRoot, { readonly: true });
          try {
            const items = service.listArtifacts({
              taskId: cmdOpts.task,
              snapshotId: cmdOpts.snapshot,
              kind: cmdOpts.kind ? ArtifactKindSchema.parse(cmdOpts.kind) : undefined,
              limit: cmdOpts.limit,
            });
            printSuccess(items, globals, (list: ArtifactRecord[]) =>
              list.length === 0
                ? "No artifacts found."
                : list
                    .map(
                      (a) =>
                        `${a.id}\t${a.status}\t${a.kind}\ttask=${a.taskId}\t${a.contentPath}`,
                    )
                    .join("\n"),
            );
          } finally {
            service.close();
          }
        },
      ),
    );

  // --- issueq event ---
  const event = program.command("event").description("Read append-only event log");

  event
    .command("read")
    .description("Read events since a sequence number or named cursor")
    .option("--since <seq>", "Read events with seq > N", (v) => Number(v))
    .option("--cursor <name>", "Named cursor to read and advance")
    .option("--no-advance", "Do not advance named cursor")
    .option("-l, --limit <n>", "Max events", (v) => Number(v), 50)
    .action(
      runAction(
        async (cmdOpts: {
          since?: number;
          cursor?: string;
          advance: boolean;
          limit: number;
        }) => {
          const globals = getGlobalOpts();
          const repoRoot = await detectWorkspaceRoot(globals.cwd);
          const payload = {
            since: cmdOpts.since,
            cursor: cmdOpts.cursor,
            advanceCursor: cmdOpts.advance,
            limit: cmdOpts.limit,
          };

          const shouldRouteWrite = Boolean(cmdOpts.cursor && cmdOpts.advance);
          const client = shouldRouteWrite
            ? await getRunningDaemonClient(repoRoot)
            : null;

          let output: EventReadOutput;
          if (client) {
            output = await client.call<EventReadOutput>("event.read", payload);
          } else {
            const readonly = !shouldRouteWrite;
            const service = IssueQService.open(repoRoot, { readonly });
            try {
              output = service.readEvents(payload);
            } finally {
              service.close();
            }
          }

          printSuccess(output, globals, (o) =>
            o.events.length === 0
              ? `No new events (lastSeq=${o.lastSeq})`
              : o.events
                  .map((e) => `#${e.seq} ${e.type} ${e.entityType}:${e.entityId}`)
                  .join("\n"),
          );
        },
      ),
    );

  return program;
}

export async function runCli(argv: string[]): Promise<void> {
  const program = createProgram();
  await program.parseAsync(argv);
}
