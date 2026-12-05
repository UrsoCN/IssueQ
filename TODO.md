# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成里程碑记录见 `RELEASE_NOTE.md`（Milestone 0 / Tag `0.1` 已归档）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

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
