# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

---

## Milestone 0（Phase 0）：基础设施与最小执行闭环

**阶段目标**：跑通 `issueq init` → 创建任务 → 后台 Supervisor 在独立 Worktree 中拉起 Coding/QA Worker → 客户端退出不丢状态 → 重新查询状态与事件日志。

### 0.1 Monorepo 与工程基建
- [x] 初始化 pnpm workspace（`package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`）
- [x] 建立包骨架：`packages/protocol`、`packages/core`、`packages/git`、`packages/runtime`、`packages/cli`
- [x] 配置 Vitest 测试基建（支持创建临时 Git 仓库作为集成测试夹具）与 `build`/`typecheck` 脚本
- [x] 配置基础代码 lint 脚本（`scripts/lint.mjs` + `pnpm lint`，校验 ESM `.js` 扩展名、分层依赖边界、Git 安全调用规范；后续可按需追加 ESLint / Biome）
- [x] 更新 `.gitignore`（忽略 `.issueq/`、`dist/`、`node_modules/` 等）

### 0.2 统一契约层（`packages/protocol`）
- [x] 定义基础枚举：TaskStatus、AgentRunStatus、QARunStatus、AgentRole、DependencyStage、ReadPolicy
- [x] 定义统一响应信封（`OkResponse` / `ErrResponse`）、统一错误码（`ErrorCode`）与 CLI 退出码映射
- [x] 使用 Zod 定义 Phase 0 核心命令的 Input / Output Schema：
  - `workflow.init`、`daemon.status`
  - `task.create`、`task.list`、`task.get`、`task.update`
  - `run.spawn`、`run.status`、`run.cancel`、`run.wait`
  - `qa.submit`、`qa.get`、`qa.list`、`event.read`
- [x] 定义首批 Event Schema（`TASK_CREATED`、`TASK_STATE_CHANGED`、`RUN_CREATED`、`RUN_STARTED`、`RUN_COMPLETED`、`RUN_FAILED`、`QA_SCHEDULED`、`QA_PASSED`、`QA_FAILED`、`QA_INCONCLUSIVE`）
- [x] 定义本地 JSON-RPC 2.0 协议类型（Client ↔ Supervisor）

### 0.3 存储、事件日志与状态机（`packages/core`）
- [x] 实现 SQLite 连接管理（WAL 模式、外键开启）与顺序化 SQL Migration 执行器
- [x] 创建 Phase 0 表结构：`events`、`tasks`、`task_dependencies`、`agent_runs`、`qa_runs`、`event_cursors`
- [x] 实现 `EventStore`：支持原子事务写入事件 + 幂等键去重 + 按 `seq` 游标增量读取
- [x] 实现三套状态机守卫（合法状态迁移表 + 非法迁移抛出 `INVALID_STATE_TRANSITION`）：
  - `TaskStateMachine`（支持 Phase 0/1 快捷路径 `READY -> ACTION_READY -> EXECUTING`）
  - `AgentRunStateMachine`
  - `QARunStateMachine`
- [x] 实现 `IssueQService` 核心用例层（纯方法调用，不耦合 CLI 或 Socket）
- [x] 补全状态机与 EventStore 单元测试（已覆盖 `Task`/`AgentRun`/`QARun` 状态机、`EventStore` 游标读取与 `idempotencyKey` 去重、`qa_runs` 迁移与流转、租约心跳与超长 Socket 路径回退）

### 0.4 Git Worktree 管理（`packages/git`）
- [x] 封装基础 Git 操作（基于 `execFile("git", ...)`，避免 shell 注入）：仓库根检测、当前 HEAD Commit、分支检查
- [x] 实现 `WorktreeManager`：在 `.issueq/worktrees/<taskId>-<runId>` 创建/列举/清理独立 Worktree（含 detached/branch 模式）
- [x] 实现 Commit 捕获、Git Ref 锚定与清理工具（`captureWorktreeResult`、`anchorRunCommit` 写入 `refs/issueq/runs/<runId>` & `refs/issueq/tasks/<taskId>`、`resolveRef`/`deleteRef`/`listIssueQRefs` 与 `WorktreeManager.cleanupExpired`）
- [x] 编写临时 Git 仓库集成测试

### 0.5 Supervisor Daemon 与 Agent Adapters（`packages/runtime`）
- [x] 实现 `AgentAdapter`（Handle 推送模型：`start(req) -> AgentRunHandle`）与 `AdapterRegistry`
- [x] 实现首批 3 个 Adapter：
  - [x] `MockAdapter`（可编程延迟/成功/失败/超时/结构化 QA 结论，专供测试）
  - [x] `ShellAdapter`（进程组隔离、日志落盘、超时/取消 `SIGTERM -> SIGKILL` 强杀兜底与 `timedOut` 上报）
  - [x] `CliAgentAdapter`（配置化命令模板启动本机 Coding Agent CLI、stdin/参数模板注入、日志落盘 `.issueq/logs/`、结构化 JSON 输出与 QA 结论解析）
- [x] 实现 `SupervisorDaemon` 与状态机联动闭环：
  - [x] `.issueq/supervisor.lock` 单例锁 + `.issueq/supervisor.pid` 存活检测 + Unix Socket 路径长度超 96 字节回退 `<tmpdir>/issueq-<hash>.sock`
  - [x] 三套状态机跨实体联动：`run.spawn(coding)` 驱动 `Task`（`READY/ACTION_READY -> EXECUTING -> QA_PENDING` / 失败回退重试或 `BLOCKED`）并回写 `headCommit` 与锚定 Git Ref；`qa.submit` 在独立临时 Worktree 检出目标 Commit 执行，按结构化结论（回退退出码）驱动 `QARun`（`QUEUED -> RUNNING -> PASSED/FAILED/INCONCLUSIVE`）并联动 `Task`
  - [x] Worker 心跳租约（Lease）、超时终止（标记 `TIMEOUT`）与取消强杀兜底
  - [x] 启动时崩溃恢复：扫描未终结 `AgentRun`/`QARun`，对归属当前运行的存活孤儿 PID 执行 `SIGTERM -> SIGKILL` 后标记 `FAILED`/`INCONCLUSIVE` 并回退卡住的 `EXECUTING` 任务
- [x] 实现 `DaemonClient`（含 `DaemonClient.forRepo` 按 PID 元信息/回退路径解析真实 `socketPath` 与 CLI 侧 `autoStart` 自动拉起后台 Daemon 逻辑）

### 0.6 CLI 与初版 Skills（`packages/cli` + `skills/`）
- [x] 搭建 `issueq` CLI 入口，统一支持 `--json`（非 TTY 默认 JSON）与规范退出码
- [x] 实现 Phase 0 命令：
  - [x] `issueq init`
  - [x] `issueq daemon start | stop | status | run`
  - [x] `issueq task create | list | get | update`（Daemon 运行时写操作优先走 RPC，保持与 Phase 1 调度一致性）
  - [x] `issueq run spawn | status | cancel | wait`
  - [x] `issueq qa submit | status | list`（完整接通后端独立 Worktree 与 `QARun` 状态闭环）
  - [x] `issueq event read [--cursor <name>] [--since <seq>]`（Daemon 运行时游标推进优先走 RPC）
- [x] 编写第一版基础 Skills：
  - `skills/issueq-planner/SKILL.md`（使用 `issueq task create` 录入结构化任务）
  - `skills/issueq-worker/SKILL.md`（在隔离 Worktree 内工作与产出规范）
  - `skills/issueq-review/SKILL.md`（独立 QA Worker 评审与结构化 `$ISSUEQ_QA_REPORT_PATH` 结论输出规范）

### 0.7 Milestone 0 验收标准（DoD）
- [x] **CLI 跨进程端到端集成测试通过**（`packages/cli/test/e2e.test.ts`）：通过子进程调用 `node packages/cli/dist/bin.js` 跑通：`init` → `task create` → `run spawn`（自动拉起后台 Daemon 并立即返回 `runId`）→ 客户端退出 → 后台 Worker 在独立 Worktree 完成执行、捕获 Commit 并更新 Task/Run 状态与事件 → 重新执行 `issueq task get --json` / `issueq event read --json` 可查到完整闭环状态；并验证 `qa submit` 完成后 `qa_runs` 正确落态为 `PASSED/FAILED`
- [x] **崩溃恢复测试通过**（`packages/cli/test/e2e.test.ts`、`packages/runtime/test/supervisor.test.ts`）：强制 `SIGKILL` Supervisor 后重启，孤儿进程被清理，未完成的 `AgentRun`/`QARun` 被正确识别并标记状态，无数据损坏，无重复拉起双 Daemon 冲突

---

## Milestone 1（Phase 1）：乱序任务调度器（Out-of-Order Scheduling）

**阶段目标**：引入 Task DAG、Resource Scoreboard 与自动调度循环，多个任务根据依赖与并发配额动态乱序发射，互不阻塞。

- [ ] **Task DAG 与环检测**
  - 实现 `task_dep_add` / `task_dep_remove` 与循环依赖检测（拒绝建环）
  - 支持 `issueq task dep add <taskId> --on <depId> --stage action`
  - 实现 `DependencyChecker`：计算任意任务的 `action` 依赖是否全部满足
- [ ] **Resource Scoreboard 与并发控制**
  - 在 `.issueq/config.json` 支持按角色配置并发上限（如 `coding`, `qa`, `repair`）与最大 Worktree 数
  - 实现 `ResourceScoreboard`：实时追踪已占用槽位与背压（Backpressure）状态
- [ ] **Priority Calculator 与 Issue Queue**
  - 实现确定性优先级计算（下游扇出权重 + 显式优先级 + 等待时长防饥饿）
  - 在 Supervisor 内接入事件驱动 + 周期 Tick 的 `SchedulerLoop`，自动将就绪任务从 `Issue Queue` 发射给空闲 Worker
- [ ] **Completion Buffer 基础版**
  - 记录乱序完成的 `taskId / runId / baseCommit / outputCommit / qaStatus / completedAt`
  - 提供 `issueq status`（总览调度队列、活跃 Worker、完成缓冲）
- [ ] **验收标准（DoD）**
  - 构造 `A -> C`、`B -> E`、`C -> E`、`D` 的 5 任务测试图（A 慢、B/D 快）：验证 A/B/D 并发发射，B/D 乱序先于 A 完成，A 完成后自动触发 C，B+C 完成后自动触发 E

> **Milestone 1 之后的路线取舍**：若优先尽早在日常开发中形成完整工程闭环，可在完成 Milestone 1 后先将 **Phase 4（基础 QA/Repair 闭环）与 Phase 5（基础安全集成）**前置到 Milestone 2 之前；若优先验证「CPU 乱序 + RCU 推测执行」核心架构构想，则按下方 Milestone 2 → Milestone 3 顺序推进。

---

## Milestone 2（Phase 2）：Preparation / Action 两阶段与 RCU Snapshot

**阶段目标**：允许下游任务在依赖未满足时提前做认知准备（Read / Analyze / Plan / Draft），并基于不可变 Snapshot 与 Read Set 在执行前做版本验证。

- [ ] **Snapshot 管理器**
  - 新增 SQLite 表 `snapshots`、`artifacts`、`read_sets`
  - 实现 `snapshot_create` / `snapshot_get` 与引用计数（`ref_count`）管理；Writer 发布新 Snapshot 不阻塞旧 Reader
- [ ] **两阶段状态流转与调度支持**
  - 启用 `PREPARING -> PREPARED -> WAITING_DEPENDENCY -> VALIDATING -> ACTION_READY / REPREPARING`
  - Scheduler 支持在 `action` 依赖未满足、但 `prep` 依赖已满足且在 Speculative Budget 内时，提前发射 `prep` Worker
- [ ] **Read Set、防静默脏读与基础版本验证**
  - 定义 `PreparedManifest` Schema（包含 `artifacts[]`、`read_set[]`、`watched_boundaries[]`、`deferred_resources[]`、`assumptions[]`）
  - 新增 CLI 命令：`issueq task prepare`、`issueq task validate`、`issueq artifact register | list`
  - 实现基础版本验证器：对比 `base_snapshot` 与最新 Snapshot 的文件哈希（支持 `eager` 与 `deferred` 策略），并对同模块契约/公共类型目录变更执行保守校验，防范 LLM 漏报 Read Set 导致的静默脏读
- [ ] **Preparation Skill**
  - 编写 `skills/issueq-preparation/SKILL.md`，规范 Agent 如何只读分析、声明 Read Set 与模块边界、标记 Deferred 资源与未验证假设
- [ ] **验收标准（DoD）**
  - 模拟 `Task A -> Task B`：在 A 运行期间 B 自动完成 Preparation 并保存 Artifact 与 Read Set；A 完成后触发 B 的 Validation：
    - 场景 1（A 未改动 B 的 Read Set 与声明边界）：B 直接复用 Preparation 结果进入 `ACTION_READY`
    - 场景 2（A 改动了 B 的关键资源或契约边界）：B 进入 `REPREPARING` 刷新后再执行

---

## Milestone 3（后续阶段规划概要）

待 Milestone 0~2 跑稳后，按以下顺序推进并细化 TODO：

- [ ] **Phase 3 — Artifact DAG 与选择性失效（Selective Invalidation）**
  - 产物级依赖图，优先基于确定性文件/目录与显式契约文件哈希（按需接入外部代码图索引，避免在 core 中自研多语言 AST 解析器），只重算受影响的单个认知产物
- [ ] **Phase 4 — QA 与 Repair 自动闭环**
  - `QA_FAILED` 自动调度 `Repair Worker`（带最大重试次数、独立 Worktree、旧 QA 自动置 `STALE`、修复后自动 Re-QA，重试耗尽统一转 `BLOCKED`）
  - 完善 `skills/issueq-repair/SKILL.md`
- [ ] **Phase 5 — Integration Queue 与安全交付**
  - 依赖顺序退休、临时 Merge Candidate 生成、冲突检测与冲突路由、集成后 CI、独立集成分支/工作区 clean 保护、`issueq integration request / approve`、人工审批边界
  - 完善 `skills/issueq-integrate/SKILL.md`
- [ ] **Phase 6 — 推测执行优化与对照实验**
  - Preparation Budget 动态调配、返工期望成本模型、过时推测任务取消与 Worktree / Ref GC
  - 在 `benchmarks/` 跑通 Baseline / Speculative Eager / Selective / Deferred 四组对照指标测量

---

## 生态封装（按需启动，不阻塞 Core 演进）

- [ ] **Harness Hooks 模板**：提供事件游标注入脚本示例（在 Coding Agent 空闲或工具调用后提示 `QA_FAILED` / `WAITING_APPROVAL`）
- [ ] **`packages/mcp`（MCP Server 薄适配层）**：直接复用 `packages/protocol` 的 Zod Schema 与 `DaemonClient` 注册 MCP Tools 与事件通知
- [ ] **`packages/dsh-plugin`**：复用同一套 `DaemonClient` 与 Schema 接入插件宿主
