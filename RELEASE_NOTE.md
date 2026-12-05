# Release Notes

本文档记录 IssueQ 各里程碑（Milestone）的阶段性发布摘要。版本与 Tag 规则见 `README.md` 与 `AGENTS.md`。

---

## 0.4 (2026-12-05) — Review 正确性、完整输入与可运维性

**Release Tag**：`0.4`；根目录与 5 个包版本：`0.4.261205`。

- 完成 P1 R1–R6 与复审修复：任务依赖输入一致性、统一原子准入、一次性终结与 pin、QA 版本门禁、失败关闭的 Prep、持久化结果重放；结构化 CLI QA 结果在 SIGKILL 后仍能恢复。
- 完成 P2 R7–R12：Action 消费 SHA-256 复核的归档产物和刷新后的 deferred 内容；完整配置契约 / 生效查询；无 500 条截断的调度与 DAG 缓存；规范路径与有效产物依赖；持久化诊断、真实磁盘容量、受保护的 GC；升级、单例、进程组和 CLI 回归。
- 本机万节点依赖链 Tick 从约 4.1 秒降至 36 毫秒（508 → 8 次 SQL），基准方法与限制见 `benchmarks/README.md`。
- 发布门禁：35 个测试文件 / 166 个用例、build / typecheck / lint / 覆盖率通过；OpenCode 与 DeepSeek Harness 的真实 Coding → 独立 QA smoke 通过。新增 `release --prepare`，先验证 / 同步版本，再在发布提交上创建新 Tag。

### 升级与行为变化

1. 停止旧 daemon 后升级并重新构建；下次打开数据库自动执行 append-only migration 004–010。0.3 带数据升级与反复重开已有 fixture 回归。
2. 旧 Prep Artifact 没有可信内容哈希时，Action 会拒绝启动，需要重新 Preparation；已有 `ACTION_READY` 任务可先转 `BLOCKED`、再转 `READY` 后执行 `task prepare`。非法或含越界路径的旧清单也需要重做。
3. config.json 非法字段不再静默回退；通过 `config validate / show` 检查。配额热更新，其他配置重启生效。
4. `maxWorktrees` 包含保留工作区；容量满后用 `gc` 查看清单，`gc --apply` 清理符合保留期的已知终态资源。pin、Artifact、当前任务提交、未提交修改、完成后新增提交和产物符号链接均受保护；日志与归档产物文件保留。
5. 受验证平台为 Linux / Node >=22；macOS 尚未纳入发布门禁，Windows 不承诺同等进程组恢复。Phase 3–6 的 Artifact DAG、自动 QA/Repair、Integration Queue 和推测对照实验仍是后续里程碑。

---

## Engineering Checkpoint (2026-12-05) — R12 升级、竞争与进程门禁

- 固化 0.3 数据库升级、旧状态重开、两进程单例竞争和 config / gc CLI E2E；SQLite immediate 事务串行处理陈旧 Supervisor 锁回收。
- 修复 leader 已退出时清理提前返回、Shell / CLI 过早结算及 bootstrap 在 SIGKILL 升级前退出的孤儿窗口；3 个真实进程回归从失败变为通过。
- CI 获取完整历史 / Tags，覆盖分支及 Tag push、PR、全量门禁与禁用真实 API 的 release dry-run。受验证平台为 Linux / Node >=22。

---

## Engineering Checkpoint (2026-12-05) — R11 诊断与保留管理

- 持久化调度、验证、启动、终结与清理诊断；status 展示阻塞原因和实际磁盘占用，maxWorktrees 纳入保留目录。
- 新增 `gc` dry-run / `--apply` 与 retention 配置，保护活跃 Run、pin、产物 / 当前提交引用及未提交修改；清理失败可定位且重复应用幂等。使用范围见 `docs/MAINTENANCE.md`。

---

## Engineering Checkpoint (2026-12-05) — R10 路径与产物依赖

- 协议统一快照 / Read Set / deferred / boundary 的相对路径，拒绝越界、绝对路径、NUL 与冲突哈希；`.` 表示根边界，旧路径别名在读取时兼容。
- requiredArtifactType 限定已知类型，要求当前已验证 Preparation 或当前 Task head 结果快照中的 VALID 产物；直接检查与批量调度返回一致的阻塞原因。

---

## Engineering Checkpoint (2026-12-05) — R9 完整调度与 DAG 成本

- 调度不再受展示 limit 限制；批量刷新依赖状态，使用拓扑 bitset 计算去重 fanout，并按依赖事件 / 外部数据库版本失效缓存。
- 510 个阻塞任务与万节点链回归通过；本机 10k Tick 从约 4.1s 降至 36ms，SQL 从 508 次降至 8 次。方法与范围见 `benchmarks/README.md`。

---

## Engineering Checkpoint (2026-12-05) — R8 配置契约

- protocol 统一配置默认值与验证，拒绝非法 JSON、未知字段、非整数配额、无效 Adapter / 模板及错误租约关系；错误包含字段路径。
- 新增 CLI / RPC `config validate / show`，显示文件配置、生效配置及重启需求；仅配额热更新，其他设置启动时冻结。
- 9 个配置回归及全量 29 文件 / 141 用例通过；使用规则见 `docs/CONFIGURATION.md`。

---

## Engineering Checkpoint (2026-12-05) — R7 Action 输入交付

- Migration 009 保存产物 SHA-256；Action 复核有效归档产物并生成独立输入清单，携带假设和执行快照中重新读取的 deferred 内容。
- 所有 Adapter 请求可读取清单；Shell 通过 `ISSUEQ_ACTION_INPUT_PATH`，CLI Agent 另有自动注入的消费提示；更新 Coding Worker 指南。
- 旧产物没有可信哈希时要求重新准备；缺失 / 替换产物拒绝启动。3 个新回归及全量 27 文件 / 132 用例通过。

---

## Engineering Checkpoint (2026-12-05) — P1 复审补充

- CLI bootstrap 在退出证据之前保存结构化 stdout，恢复时重建 verdict / 提交等结果，防止 `FAILED + exit 0` 在报告写入前崩溃被误判通过。
- Action 在异步 Adapter 启动后以及实际执行授权处重验依赖输入；上游 Repair 改变版本时拒绝旧输入执行。
- 旧终态 QA 使用已记录 verdict 幂等修复 Task / Completion 投影，不覆盖新的 attempt。
- 新增 4 个回归；`pnpm test:ci` 通过，26 文件 / 129 用例及覆盖率门槛通过。

---

## Engineering Checkpoint (2026-12-05) — Review R6 原子结果与崩溃恢复

- Migration 008 记录 Run 完成意图；Git 捕获 / Run Ref 锚定后，单事务应用 Run、Task、Completion、Snapshot、Prep / QA 与 pin，失败整体回滚且保留重放决策。
- checkout 前记录规划路径；Shell / CLI bootstrap 保留脱敏 PID / 退出证据，落库后 activate，Supervisor 失联自动终止进程组。
- 启动重放意图并核对旧终态，清理失败工作区及 pin，从当前 head 修复 Ref；不覆盖新 attempt，不误用主工作区后续提交。
- 新增 20 个回归（6 Core、6 Runtime、8 真实 SIGKILL E2E）；`pnpm test:ci` 通过，25 个测试文件 / 125 个用例和覆盖率门槛通过；`pnpm release` 与 OpenCode / DeepSeek Harness 真实 smoke 均通过。Linux 崩溃窗口已实测，其他平台范围见 DESIGN / TESTING。

---

## Engineering Checkpoint (2026-12-05) — Review R5 Preparation 失败关闭

- Prep 强制真实 Git Snapshot 与独立 Worktree；捕获或隔离失败不再回退主工作区或空输入。
- 报告显式声明输入及数组，核对 eager 哈希、只读边界与产物可读性；错误结构化保留并 BLOCKED，产物先归档后清理。
- 14 个回归用例覆盖输入 / 报告失败、有效空报告和持久化产物；`pnpm test:ci` 通过（22 个测试文件 / 105 个用例及覆盖率门槛）；`pnpm release` 和两个真实 Harness smoke 均通过。

---

## Engineering Checkpoint (2026-12-05) — Review R4 QA 版本门禁

- 持久化当前 QA attempt 和原始 verdict；提交或 attempt 不匹配时记 STALE，禁止旧结果推进 Task 或覆盖当前 Completion。
- Head 变化撤销旧 QA；所有 QA 完成、异常和启动失败统一通过 Core 结果入口，明确结构化报告优先及退出码回退策略。
- 8 个回归覆盖旧提交 PASS / FAIL、attempt 逆序、Repair 晚到及报告 / 退出码冲突。
- 验证：`pnpm test:ci`、`pnpm release` 通过，21 个测试文件 / 91 个用例及覆盖率门槛通过，两个真实 Harness smoke 均通过。

---

## Engineering Checkpoint (2026-12-05) — Review R3 一次性终结与 Snapshot pin

- Snapshot pin 按 runId 持久化所有权并幂等释放；取消一个 Reader 不影响其他 Reader，也不能通过匿名释放减掉活跃引用。
- 完成、取消、超时、正常停止与恢复共用 finalizer；中断状态及 Completion QA 在 Core 单事务更新，Prep 取消后可显式恢复重新准备。
- 回归覆盖多读者、重复取消、晚到回调、完成竞争、Graceful Stop 与 pin 重开；`pnpm test:ci`、`pnpm release` 通过，20 个测试文件 / 83 个用例及覆盖率门槛通过，两个真实 Harness smoke 均通过。

---

## Engineering Checkpoint (2026-12-05) — Review R2 启动准入

- 所有启动入口共用原子 Run 认领和角色 / Worktree / speculative 配额预留；SQLite 唯一约束阻止重复阶段 Worker 和同提交 QA。
- CLI / RPC 支持请求幂等键，重试复用原 Run；核对 Adapter 能力，启动后 PID 落库失败会取消 Handle 并回收工作区及预留。
- 验证：`pnpm test:ci`、`pnpm release` 通过，19 个测试文件 / 77 个用例及覆盖率门槛通过；9 个准入回归覆盖竞争、超时重试与故障清理，两个真实 Harness smoke 均通过。

---

## Engineering Checkpoint (2026-12-05) — Review R1 输入版本绑定

- 区分仓库发布、任务结果和任务依赖输入快照；按 action 依赖闭包确定性组合提交，冲突阻止执行，输入 Commit 通过内部 Ref 锚定。
- 持久化验证通过的 Snapshot；Preparation / 验证 / Action 共用任务输入，Action 启动前重验依赖版本并持有读取引用。
- 回归验证真实文件消费、逆序完成的两个上游、Repair 后排队计划失效、组合冲突与传递依赖隔离。
- 验证：`pnpm test:ci`、`pnpm release` 通过，18 个测试文件 / 68 个用例及覆盖率门槛通过；OpenCode 与 DeepSeek Harness 的真实 Coding → QA smoke 均通过。

---

## Engineering Checkpoint (2026-12-05) — TDD 工作流与测试分层

- Vitest 拆分为 unit / integration / e2e 三个 project；源码测试支持即时 watch，CLI E2E 自动构建并验证生产导出。
- TypeScript 检查覆盖 TS 测试、共用 fixture 与 Vitest 配置；修正 `TaskCreateInput` 的类型，使 Schema 默认字段在原始输入中可省略。
- 共用临时 Git 仓库、Service / Supervisor 清理和带诊断信息的等待 helper；调度与推测准备通过手动完成的 Adapter 控制顺序。
- 增加事务回滚、重复配额释放、多读者 snapshot 以及缺失 / 无效 QA 报告的回归验证。
- 增加 V8 覆盖率与关键模块门槛、GitHub Actions CI，以及 `docs/TESTING.md` 的 Red → Green → Refactor 开发流程。
- smoke 支撑代码测试重命名为 `agent-smoke-support.unit.test.mjs`，真实 Harness smoke 继续使用独立的 opt-in 入口。
- 验证：`pnpm test:ci` 与 `pnpm release` 通过，17 个测试文件 / 64 个用例通过；源码 watch 已实测 Red → Green 自动重跑，OpenCode 与 DeepSeek Harness 的真实 Coding → QA 联调均通过。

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
