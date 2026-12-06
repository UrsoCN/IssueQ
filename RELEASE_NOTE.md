# Release Notes

本文档归档已完成的里程碑；未完成工作仅保留在 `TODO.md`。版本与 Tag 规则见 `README.md` 与 `AGENTS.md`。

## 未发布 — 生态薄封装（以 0.5 为基线）

- **MCP stdio**：新增 `@issueq/mcp`，标准 SDK 工具发现 / 调用、领域错误回传、显式写方法开放和可选 `issueq.events` logging notifications。关闭 MCP 不停止 daemon 或取消 Worker。
- **DeepSeek Harness 插件**：新增 `@issueq/dsh-plugin`，对接 dsh `0.2.2-rc.5` / Cordis `4.1` 的实际 ToolsService，按宿主生命周期注册 / 注销工具。宿主依赖仅作类型导入和 peer 声明。
- **Hooks 模板**：空闲 / 工具调用后的即时只读事件查询，输出宿主可注入的 QA / 当前待审批提示与可重放 seq；处理失败不返回成功游标。
- **统一薄转换**：Protocol 负责 Zod→JSON Schema，Runtime 共用工具名称映射和 typed Client 转发。只读工具默认开放，写方法逐项配置；配置不替代实际审批 / 执行的用户授权。未新增业务状态机、数据库迁移、调度线程或插件事件总线。
- **接入文档与门禁**：`docs/ECOSYSTEM.md`、Hooks README 和项目状态同步更新；两个新包纳入 build、typecheck、lint 和各层测试。74 个测试文件 / 381 个用例、覆盖率与 release 门禁通过，OpenCode `2.4.5` / DeepSeek Harness `0.2.2-rc.5` 的真实 Coding→独立 QA smoke 均通过。release 脚本将新增包同步为 `0.5.261206`；现有 `0.5` Tag 保持为原发布基线。

使用边界：先初始化并启动目标工作区 daemon；事件通知是提示，消费方保存成功处理的 seq，必要时重放。接入配置见 [生态接入](docs/ECOSYSTEM.md)。

## 0.5 (2026-12-06) — 自动工程闭环、安全交付与核心加固

**Release Tag**：`0.5`；发布时根目录与 5 个包版本：`0.5.261206`。完成 Milestone 3–5、B1–B3 与 Review H1–H6。

### 核心交付

- **自动 QA / Repair 与结果保护**：默认关闭的 QA→Repair→Re-QA，共享容量配额，持久化独立预算、退避及 pause / resume / reset；Repair 接收完整、提交绑定的 QA 缺陷。依赖提交 / 验收规格变化使过时结果失效，阻止晚到 QA / 交付，支持显式 `task redo`。
- **安全集成与交付**：独立 Integration 队列、隔离候选 CI 与精确审批，同目标依赖按匹配版本交付后解锁。持久化 intent、Git 原子 target CAS + receipt 和投影重放覆盖真实 SIGKILL 窗口，见 `docs/INTEGRATION.md`。
- **不可变 Artifact DAG 与局部重准备**：逻辑键 / 版本 heads / 精确输入边、逐产物与传递失效；局部 Prep 接收 SHA-256 复核的保留字节，只替换失效版本。Action / deferred 输入绑定当前验证版本，启动和晚到报告重验，见 `docs/ARTIFACTS.md`。
- **工作流指标与有界推测**：只读、可复算的耗时 / 交付 / 上报用量与资源指标，缺失用量为 unknown；四种策略的 36 次真实子进程对照验证最终内容。默认 static，opt-in measured 在静态硬上限内使用近期证据，不承诺普遍提速、LLM 收益或 Token / 成本预算，见 `docs/METRICS.md`、`docs/SPECULATION.md` 与 `benchmarks/README.md`。
- **运行时与存储加固**：UTF-8 输出尾部、背压与持久化恢复证据；RPC 断连 / 响应 ID / 帧限制及错误隔离；定向恢复、并发迁移、两阶段写屏障和受保护 GC。减少重复 Snapshot / Git / 图查询与目录扫描，保留启动新鲜性和失败关闭的路径边界。
- **共用客户端接口**：`RPC_METHODS` 统一输入 / 输出 / 只读契约，强类型 Client 双端校验；Runtime 共用 daemon 发现与有界启动，补齐只读查询。`event.wait` 提供有界过滤 / 分页和断连清理，在线 / 离线 `run wait` 共用实现，不推进游标、不启动 daemon 或因等待超时取消 Worker，见 `docs/RPC.md`。

### 升级与行为边界

- 停止旧 daemon，升级并重新构建；数据库自动追加 migrations 011–017，保留历史与游标。未知依赖来源保守失效；旧 Prep 缺少规格绑定需全量重准备，旧 QA 缺少验收规格绑定需重新 QA。
- 自动 QA 必须提供合法结构化报告，非法报告记 INCONCLUSIVE；手动 QA 保留退出码回退。
- Integration 仅支持未被任何 Worktree checkout 的本地目标分支，主工作区必须 clean；不修改用户索引 / 文件或 push。`approver` 仅为审计标签，不是身份认证。
- Typed Client 不再接受调用者指定的 `<TResult>`，实验传输使用显式 `callRaw`；无参方法严格校验，`scheduler.tick` 不接受额外 `force`。`run wait --interval` 控制离线轮询 / 重连。
- Linux / Node >=22 为已验证平台；macOS 尚未纳入门禁，Windows 不承诺同等进程组恢复。后续仅保留按需生态适配，见 `TODO.md`。

### 验证

69 个测试文件 / 369 个用例、build / typecheck / lint / 覆盖率及 release 门禁通过；OpenCode / DeepSeek Harness 真实 Coding → 独立 QA smoke 通过。

---

## 0.4 (2026-12-05) — 执行正确性、完整输入与运维补强

**Release Tag**：`0.4`；发布时根目录与 5 个包版本：`0.4.261205`。完成 P1 R1–R6、复审修复与 P2 R7–R12。

### 核心交付

- **完整、可信的执行输入**：Prep / 验证 / Action 共用确定性依赖输入，执行授权时重验；Prep 隔离与报告失败明确阻止执行。Action 消费 SHA-256 复核的归档产物和刷新后的 deferred 内容，路径规范与当前版本的 VALID 产物依赖统一校验。
- **状态一致性与崩溃恢复**：所有入口统一原子准入、配额与请求幂等；完成 / 取消 / 超时共用一次性终结和 run-owned pin。持久化结果意图与 PID 启动屏障支持 SIGKILL 后重放；QA 按当前提交 / attempt 放行，结构化 CLI verdict 可恢复。
- **配置与调度**：新增 `config validate / show`，明确热更新与重启范围；消除 500 条候选截断，批量检查依赖并缓存 fanout。本机 10k 依赖链 Tick 从约 4.1 秒降至 36 毫秒，SQL 从 508 次降至 8 次（见 `benchmarks/README.md`）。
- **诊断与运维**：持久化失败和阻塞原因，`maxWorktrees` 纳入实际保留目录；新增受引用与本地修改保护的 `gc`。补齐 0.3 升级、旧状态重开、单例竞争、进程组清理及 CLI 回归。
- **验证与发布门禁**：unit / integration / e2e 分层、共享 fixture、覆盖率与 CI 检查；35 个测试文件 / 166 个用例、build / typecheck / lint / 覆盖率及 OpenCode / DeepSeek Harness 真实 Coding → 独立 QA smoke 通过。新增 `release --prepare`，验证并同步版本后在发布提交上创建新 Tag。

### 升级与行为变化

- 停止旧 daemon，升级并重新构建；数据库自动追加 migration 004–010，0.3 带数据升级与反复重开已有回归。
- 旧 Prep Artifact 缺少可信哈希，或清单路径非法时，需要重新 Preparation；已有 `ACTION_READY` 任务可转 `BLOCKED → READY` 后执行 `task prepare`。
- 非法配置返回字段错误；配额热更新，其他设置重启生效，见 `docs/CONFIGURATION.md`。
- 保留工作区会占用容量；`gc` 默认预览，`gc --apply` 清理符合保留期的已知终态资源。pin、Artifact / 当前提交引用、未提交修改、完成后新增提交及产物符号链接受保护；日志与归档产物文件保留，见 `docs/MAINTENANCE.md`。

已验证平台为 Linux / Node >=22；macOS 尚未纳入发布门禁，Windows 不承诺同等进程组恢复。Phase 3–6 的 Artifact DAG、自动 QA / Repair、Integration Queue 与推测对照实验见 `TODO.md`。

---

## 0.3 (2026-12-05) — Milestone 2 / Phase 2 两阶段推测准备与 RCU Snapshot

**Checkpoint Tag**：`0.3`（包版本号：`0.3.261205`）

Milestone 2 在乱序任务调度器之上引入了 **Preparation / Action 两阶段执行** 与 **RCU-inspired 不可变 Snapshot** 机制：允许下游任务在 `action` 依赖尚未满足时，基于不可变快照提前完成只读认知准备（分析、规划、草稿与 Read Set 声明），并在上游完成后通过确定性哈希与保守契约边界校验决定直接复用或局部重算。

### 核心交付摘要

- **RCU Snapshot 管理器、Artifact 与 Read Set（`@issueq/git` + `@issueq/protocol` + `@issueq/core`）**
  - `@issueq/git` 新增基于 `execFile("git", ...)` 的 `captureGitFileHashes`（`git ls-tree -r -z`）与 `listChangedFilesBetweenCommits`。
  - 追加 SQL Migration `003_milestone2_snapshots_artifacts_readsets`，新增 `snapshots`、`artifacts`、`read_sets`、`task_preparations` 表及 `agent_runs.base_snapshot_id` 列。
  - 实现 `SnapshotManager`（`packages/core/src/snapshot.ts`）：支持无锁发布不可变 Snapshot（Writer 发布新 Snapshot 绝不阻塞旧 Reader）、`ref_count` 读写引用计数管理与 `gc_eligible` 标记，以及 Artifact 注册与 `PreparedManifest`（`artifacts[]`、`read_set[]`、`watched_boundaries[]`、`deferred_resources[]`、`assumptions[]`）事务化持久化。

- **保守版本验证与防静默脏读（`@issueq/core`）**
  - 实现 `SnapshotValidator`（`packages/core/src/validator.ts`）与 `IssueQService.validateTaskPreparation`：
    - 对比 `base_snapshot` 与最新 Snapshot 的文件哈希，支持 `eager`（变更即失效）与 `deferred`（延迟至 Action 阶段刷新，不触发重算）策略。
    - 校验显式 `watched_boundaries[]`，并对 Read Set 所在模块目录内发生变更的契约/公共类型文件执行保守校验，防范 LLM 漏报 Read Set 导致的静默脏读（Silent Stale Read）。
    - 验证通过触发 `VALIDATING -> ACTION_READY`（Artifact 置 `VALID`，写入 `VALIDATION_PASSED`）；失效触发 `VALIDATING -> REPREPARING`（Artifact 置 `INVALID`，写入 `VALIDATION_FAILED`）。

- **两阶段调度流转与 Speculative Budget（`@issueq/core` + `@issueq/runtime` + `@issueq/cli`）**
  - 完整启用 `PREPARING -> PREPARED -> WAITING_DEPENDENCY -> VALIDATING -> ACTION_READY / REPREPARING` 两阶段状态流转。
  - `ResourceScoreboard` 与 `IssueQueue` 支持 `speculativePrepEnabled` 与 `speculativeBudget`：当 `action` 依赖未满足、`prep` 依赖已满足且在推测预算内时提前发射 `prep` Worker，同时确保 `coding` 与紧急 `REPREPARING` 优先级始终高于新推测准备任务。
  - `SupervisorDaemon` 在启动与每次 Coding/Repair 捕获新 Commit 时自动发布新 RCU Snapshot，并在 `SchedulerLoop` 中自动对依赖已解锁的 `WAITING_DEPENDENCY` 任务执行版本验证与重算调度。
  - 新增 `snapshot.create|get|list`、`artifact.register|list`、`task.prepare`、`task.validate` RPC 与对应 CLI 命令（`issueq snapshot ...`、`issueq artifact ...`、`issueq task prepare`、`issueq task validate`）。

- **Preparation Skill（`skills/issueq-preparation/SKILL.md`）**
  - 新增 `issueq-preparation` Skill，规范 Prep Worker 的只读分析边界、`PreparedManifest` 输出格式、`eager`/`deferred` 读取策略、模块边界声明与未验证假设记录。

### 验证与验收（DoD）

- 通过 12 组 Vitest 测试套件（共 45 个用例），新增 RCU Snapshot 生命周期单测、`SnapshotValidator` 防静默脏读单测、跨进程 CLI `snapshot`/`artifact`/`prepare`/`validate` E2E 测试，以及 **Milestone 2 DoD 端到端测试**（现位于 `packages/runtime/test/speculative.integration.test.ts`）：
  - **场景 1（干净复用）**：A 运行期间修改无关文件与 `deferred` 资源，B 提前完成 Preparation 并等待；A 完成后自动触发验证通过，B 直接复用结果进入 `ACTION_READY -> EXECUTING`（零重算）。
  - **场景 2（契约失效与重算）**：A 修改 B 所属模块的契约类型文件（即使未在 `read_set` 显式列举），B 验证捕获边界冲突转入 `REPREPARING`，基于最新 Snapshot 重算并通过验证后自动完成执行。
  - **Speculative Budget 校验**：多下游任务并发争抢时严格受 `speculativeBudget` 上限约束。

### 下一阶段规划

- **Milestone 3（Phase 3 ~ Phase 6）**：Artifact DAG 与选择性失效（Phase 3）、QA/Repair 自动闭环（Phase 4）、Integration Queue 与安全交付（Phase 5）、推测执行优化与对照评测（Phase 6），详见 `TODO.md`。

---

## 0.2 (2026-12-05) — Milestone 1 / Phase 1 乱序任务调度器（Out-of-Order Scheduling）

**Checkpoint Tag**：`0.2`（包版本号：`0.2.261205`）

Milestone 1 在 Phase 0 最小执行闭环的基础上，引入了完整的确定性乱序调度能力：支持 Task DAG 依赖图与环检测、角色并发与 Worktree 配额记分板、基于下游扇出与防饥饿等待加权的优先级队列、事件驱动 + 周期 Tick 的 `SchedulerLoop`，以及乱序完成的 Completion Buffer 与总览视图。

### 核心交付摘要

- **Task DAG 与循环依赖检测（`@issueq/protocol` + `@issueq/core` + `@issueq/runtime` + `@issueq/cli`）**
  - 新增 `CYCLIC_DEPENDENCY` 错误码（退出码 `3`）、`TASK_DEPENDENCY_REMOVED` 事件与 `task.dep.*` Zod Schema。
  - 实现 `DependencyChecker` 与 DAG 算法（`packages/core/src/dag.ts`）：支持自环/直接环/多跳环检测、跨阶段（`prep` / `action` / `integration`）依赖满足度评估（支持默认编码完成与严格 QA 门禁两种策略）及传递下游扇出统计。
  - 在 `SupervisorDaemon` 接入 `task.dep.add|remove|list|check` RPC，并在手动 `run.spawn(coding)` 时校验 `action` 依赖；CLI 新增 `issueq task dep add|remove|list|check`。

- **Resource Scoreboard 与并发配额控制（`@issueq/core` + `@issueq/runtime`）**
  - 扩展 `.issueq/config.json`（`IssueQConfig`），支持全角色并发上限（`planner` / `prep` / `coding` / `qa` / `repair` / `integrator`）、全局最大 Worktree 数量（`maxWorktrees`）及 `scheduler` 调度参数。
  - 实现 `ResourceScoreboard`（`packages/core/src/scoreboard.ts`）：实时追踪槽位与 Worktree 占用、支持槽位预占/重映射（rekey）与活跃 Run 状态重建，并在触及角色上限或 Worktree 上限时输出结构化背压（Backpressure）原因。

- **Priority Calculator、Issue Queue 与 `SchedulerLoop`（`@issueq/core` + `@issueq/runtime` + `@issueq/cli`）**
  - 实现确定性 `PriorityCalculator` 与 `IssueQueue`（`packages/core/src/scheduler.ts`）：按角色层级 + 显式优先级 + 传递下游扇出权重 + 等待时长防饥饿加权（带上限）对可执行任务排序。
  - 在 `SupervisorDaemon` 内接入事件驱动 + 周期 Tick 的 `SchedulerLoop`（`packages/runtime/src/scheduler-loop.ts`），配合持久化 `scheduler_loop` 事件游标兜底扫描，在任务/依赖变更及 Worker 结束时即时唤醒并自动发射就绪任务，写入 `SCHEDULER_DISPATCHED` 事件。
  - 新增 `scheduler.start|pause|tick|status` RPC 与 `issueq scheduler start|pause|tick|status` CLI 命令。

- **Completion Buffer 与 `issueq status`（`@issueq/core` + `@issueq/runtime` + `@issueq/cli`）**
  - 新增顺序化 SQL Migration `002_milestone1_completion_buffer`，持久化记录乱序完成任务的 `taskId / runId / baseCommit / outputCommit / qaStatus / completedAt` 并写入 `COMPLETION_RECORDED` 事件。
  - `SupervisorDaemon` 在 Coding/Repair 捕获新 Commit 后自动登记 Completion Buffer，并在 QA 启动与落态（`RUNNING` / `PASSED` / `FAILED` / `INCONCLUSIVE`）时同步更新 `qaStatus`。
  - 新增 `workflow.status` / `completion.list` RPC 与顶层 `issueq status` 命令（Daemon 运行时走 RPC 实时视图，离线时以只读 SQLite 重建队列与记分板视图）。

### 验证与验收（DoD）

- 通过 9 组 Vitest 测试套件（共 35 个用例），覆盖 Task DAG 与环检测单测、ResourceScoreboard 配额/背压单测、PriorityCalculator/IssueQueue 排序单测、跨进程 CLI 端到端测试，以及 **Milestone 1 DoD 5 任务乱序调度 E2E 测试**（`A -> C`、`B -> E`、`C -> E`、`D`，验证 A/B/D 并发发射、快任务 B/D 乱序先于慢任务 A 完成、A 完成后自动触发 C、B+C 完成后自动触发 E，且全部 Commit 锚定并按乱序完成时间写入 Completion Buffer）。

### 下一阶段规划

- **Milestone 2（Phase 2 — Preparation / Action 两阶段与 RCU Snapshot）**：Snapshot 管理器、`PREPARING -> PREPARED -> VALIDATING` 两阶段流转、Read Set 防静默脏读验证与 Preparation Skill（或按需前置 Phase 4 QA/Repair 自动闭环与 Phase 5 安全集成，详见 `TODO.md`）。

---

## 0.1 (2026-12-05) — Milestone 0 / Phase 0 最小执行闭环

**Checkpoint Tag**：`0.1`（包版本号：`0.1.261205`）

Milestone 0 完成了 IssueQ 本地优先异步多 Agent 执行引擎的基础设施与最小端到端闭环：支持 `issueq init` 初始化工作区、创建结构化任务、自动拉起后台常驻 `SupervisorDaemon` 在独立 Git Worktree 中异步执行 Coding / QA Worker，并在客户端退出后持续推进状态、捕获 Commit 与记录可增量消费的事件流。

### 核心交付摘要

- **Monorepo 与工程基建**
  - 建立严格 ESM（`NodeNext`）的 pnpm Workspace 五包分层架构：`@issueq/protocol`、`@issueq/core`、`@issueq/git`、`@issueq/runtime`、`@issueq/cli`。
  - 配置 Vitest 测试基建（支持临时 Git 仓库夹具）与 `pnpm build` / `pnpm typecheck` / `pnpm lint`（`scripts/lint.mjs` 校验 ESM `.js` 扩展名、分层依赖边界与 Git 安全调用）。

- **统一契约层（`@issueq/protocol`）**
  - 定义核心领域枚举（`TaskStatus`、`AgentRunStatus`、`QARunStatus`、`AgentRole`、`DependencyStage`、`ReadPolicy`）、统一响应信封（`OkResponse` / `ErrResponse`）、错误码与 CLI 退出码映射、本地 JSON-RPC 2.0 帧。
  - 使用 Zod 定义 Phase 0 命令、事件、QA 报告与 CLI Adapter 配置的统一 Schema。

- **持久化、事件日志与状态机（`@issueq/core`）**
  - 实现 `better-sqlite3`（WAL 模式 + 外键约束）连接管理与顺序化 SQL Migration，落地 `events`、`tasks`、`task_dependencies`、`agent_runs`、`qa_runs`、`event_cursors` 表结构。
  - 实现原子事务 `EventStore`（支持 `idempotency_key` 去重与按 `seq` 命名游标增量读取）以及 `Task` / `AgentRun` / `QARun` 三套正交状态机守卫与 `IssueQService` 用例层。

- **Git Worktree 隔离管理（`@issueq/git`）**
  - 基于 `execFile("git", ...)` 实现无 shell 拼接的 Git 基础封装与 `WorktreeManager`（`.issueq/worktrees/<taskId>-<runId>` 创建、列举、清理与过期回收）。
  - 实现 Worktree Commit 捕获与 `refs/issueq/runs/<runId>` / `refs/issueq/tasks/<taskId>` Ref 锚定及清理工具。

- **后台 Supervisor 与 Agent Adapter 运行时（`@issueq/runtime`）**
  - 实现 Handle 推送模型 `AgentAdapter` / `AdapterRegistry` 与首批 3 个适配器：`MockAdapter`（测试用）、`ShellAdapter`（进程组隔离、日志落盘、超时/取消 `SIGTERM -> SIGKILL` 强杀）、`CliAgentAdapter`（配置化模板驱动本机 Coding Agent CLI 与结构化 QA 结论解析）。
  - 实现 `SupervisorDaemon` 与 `DaemonClient`：`.issueq/supervisor.lock` 单例锁、PID 存活检测、超长 Unix Socket 路径（>96B）回退 `<tmpdir>/issueq-<hash>.sock`、Worker 租约心跳与超时监控。
  - 打通跨实体状态联动与独立 QA Worktree 评审闭环，以及 Daemon 重启时的崩溃恢复（识别未终结 `AgentRun` / `QARun`、清理存活孤儿进程并安全回退卡住的任务状态）。

- **薄 CLI 与初版 Skills（`@issueq/cli` + `skills/`）**
  - 实现 `issueq` 命令集：`init`、`daemon start|stop|status|run`、`task create|list|get|update`、`run spawn|status|cancel|wait`、`qa submit|status|list`、`event read`，统一支持 `--json`（非 TTY 默认 JSON）、自动拉起后台 Daemon 及运行期写操作 RPC 路由。
  - 提供首批 3 份跨 Harness 工作指南：`skills/issueq-planner/SKILL.md`、`skills/issueq-worker/SKILL.md`、`skills/issueq-review/SKILL.md`。

### 验证与验收（DoD）

- 通过 5 组 Vitest 测试套件，覆盖状态机与 `EventStore` 单元测试、临时 Git 仓库 Worktree 集成测试、Supervisor 运行时测试、跨进程 CLI 端到端闭环测试（`init → task create → run spawn → 后台完成与 Commit 捕获 → qa submit → 状态与事件查询`），以及 `SIGKILL` 崩溃恢复与双 Daemon 互斥测试。

### 下一阶段规划

- **Milestone 1（Phase 1 — 乱序任务调度器）**：Task DAG 与环检测、Resource Scoreboard 并发配额与背压控制、确定性 Priority Calculator 与 `SchedulerLoop`、Completion Buffer 基础版（详见 `TODO.md`）。
