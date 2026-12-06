# Release Notes

本文档归档已完成的里程碑；未完成工作仅保留在 `TODO.md`。版本与 Tag 规则见 `README.md` 与 `AGENTS.md`。

## 未发布 — Review H6 只读事件等待与客户端接入（2026-12-06）

- **有界事件等待**：`event.wait` 支持类型 / 实体过滤、分页、固定命名游标起点及 0–30 秒超时；不创建 / 推进持久化游标。首读前注册、事务后合并通知和已提交数据重读避免丢失唤醒 / 回滚泄漏，100ms 兜底其他 SQLite Writer，序号不变不逐观察者重扫；最多 256 个等待，断连 / 停机释放监听和计时器，不占写屏障。
- **共用 Run 等待**：Runtime `waitForRun` 接入 CLI，在线初次发现后等待终结事件并只读查询状态，消除每轮双 RPC；离线终态立即返回，断连回退，不自动启动 daemon 或因等待超时取消 Worker。Typed Client 为长轮询留传输余量，`--interval` 控制离线轮询 / 重连；架构文档撤下未实现的流式订阅声明，完整语义见 `docs/RPC.md`。
- **验收**：新增 17 个回归，69 文件 / 369 用例、build / typecheck / lint / 覆盖率及 release 门禁（OpenCode / DeepSeek Harness 真实 Coding → QA）通过。H1–H6 全部归档，TODO 仅保留按需生态封装；未创建 Tag 或执行远程操作。

---

## 未发布 — Review H5 共用 RPC 与启动发现（2026-12-06）

- **端到端契约**：统一 `RPC_METHODS` 输入 / 输出 / readonly，强类型 handler 全覆盖，Client 推导类型且双端校验；旧 `<TResult>` 调用迁移，实验 wire 使用显式 `callRaw`。补齐只读 Runs / Prep / Integration prerequisites 查询，维护期间可用，不推进事件；tick 返回完成后的状态。
- **共享发现与有界启动**：Runtime 接管 Git root / PID Socket 发现及调用方提供的 launcher，真实路径合并 symlink 别名，失败可重试；整体期限覆盖探测 / 挂起 launcher / readiness，超时发出协作 abort，不杀已启动 daemon。不兼容 peer 阻止重复启动，长 Socket 旧元数据仍可发现。契约与所有权见 `docs/RPC.md`。
- **验收**：新增 24 个回归，66 文件 / 352 用例、build / typecheck / lint / 覆盖率及 release 门禁（OpenCode / DeepSeek Harness 真实 Coding → QA）通过。H5 从 TODO 移除，H6 待完成；未创建 Tag 或执行远程操作。

---

## 未发布 — Review H4 热路径与启动新鲜性（2026-12-06）

- **减少重复工作**：Snapshot 创建只验证输入一次，引用记账走标量路径，公共完整返回仍验证持久化清单；新建 Prep 输入复用本次 Git 文件扫描，缓存 / 手动输入继续核验。有效性检查共享单次图数据、批量读取结果 Run，保留旧 inputKey；没有执行结果时跳过图加载。
- **缓存与启动保护**：同值采样不抢写锁，变化仍在 IMMEDIATE 内复查；配置 / Schema 缓存覆盖调用者污染、其他连接写入、DDL 与回滚。目录体积共享扫描并缓存 1 秒，容量实时读取。空锁短退避；Prep / Reprepare 提示覆盖 CLI 与自动调度，命令型 Adapter 不拼接自然语言；异步启动重读状态 / Repair 输入，激活时拒绝 BLOCKED 和过时输入并清理资源。
- **验收**：新增 23 个回归，62 文件 / 328 用例、build / typecheck / lint / 覆盖率与 release 门禁通过；H4 从 TODO 移除，H5–H6 待完成，无新 Tag 或远程操作。

---

## 未发布 — Review H3 写屏障与边界正确性（2026-12-06）

- **两阶段互斥**：暂停新准入，排空 tick / build / watchdog / 启动终结链后再冻结 Worker 投影、诊断与心跳；避免 finalizer 和 delivery 自等待，异常也解锁，恢复时为健康 Worker 续租。共用只读分类，依赖 / Completion 查询保持可用。
- **失败关闭的边界**：Prep 归档真实路径限定于 Worktree / artifactsDir（拒绝路径和 symlink 外跳）；根目录成员与契约统一匹配。失败 / 过期 CI 停止等待计时；损坏 Worktree 受保护并返回错误，GC 继续其他候选，预览不写诊断。
- **验收**：新增 19 个回归，60 文件 / 305 用例、build / typecheck / lint / 覆盖率与 release 门禁（OpenCode / DeepSeek Harness 真实 Coding → QA）通过；H3 从 TODO 移除，H4–H6 待完成，无新 Tag 或远程操作。

---

## 未发布 — Review H2 定向恢复与数据库底座（2026-12-06）

- **定向恢复**：只释放实际终态 live pins、清理磁盘/Git 残留临时 Worktree、修复不一致的已知 Task Ref；保留成功 Coding/Repair 及未知/被占用目录，消除无效删除与虚假诊断，真实清理失败仍可见。
- **并发与查询底座**：migration 017 补齐 finalization / pin / QA / JSON lookup / Worktree / Task-head 索引，并维护可回填、事务内派生的旧终态待恢复标记；重启不再扫描全部已处理 Run。迁移在 IMMEDIATE 锁内复查版本，失败关闭连接；旧数据与游标保留。
- **验收**：59 个测试文件 / 286 个用例、build / typecheck / lint / 覆盖率及 release 门禁（OpenCode / DeepSeek Harness 真实 Coding → QA）通过；真实双进程新库/0.3 升级、EXPLAIN 索引命中、千级批量查询、反复恢复与 Ref 修复已验证，异步收尾测试等待实际资源 / Ref 同步。H2 项目从 TODO 移除，继续 H3–H6；不创建新 Tag 或进行远程操作。

---

## 未发布 — Review H1 输出与传输可靠性（2026-12-06）

- **尾部证据保留**：CLI 与 managed Worker 共用按字节限制的 UTF-8 解码尾部窗口（256 KiB），durable stdout 原子替换，转发尊重管道背压并在退出前排空，完整原始日志仍保留；真实 SIGKILL 后恢复尾部 QA 缺陷、Token 与成本。
- **可靠传输与错误隔离**：断连立即失败，响应 ID 校验，双向 UTF-8 解码；请求帧最多 1 MiB，超限连接关闭且不分发。停机主动关闭残留 Socket；日志失败终结 Worker，QA 报告写失败保留用量并返回失败，Server / watchdog / finalizer 的二次诊断或日志失败不变成未捕获异常。
- **验收**：56 个测试文件 / 276 个用例、build / typecheck / lint / 覆盖率及 release 门禁（OpenCode / DeepSeek Harness 真实 Coding → QA）通过；新增 18 个行为回归并扩展真实崩溃恢复。按已有 Tag `0.5` 同步包版本 `0.5.261206`。已完成项目从 TODO 移除；后续 H2–H6 按依赖推进，不启动外围生态或创建新 Tag。

---

## 未发布 — B3 有界预算与过时推测保护（2026-12-06）

- **证据驱动准入**：默认 static，opt-in measured 以近期 Prep 跟踪耗时 / 保守失效估计在静态硬上限内调配新增推测；覆盖率不足回退，必需 Prep 不被限流，判定幂等归档。不承诺 LLM 收益或 Token / 美元预算，规则见 `docs/SPECULATION.md`。
- **规格与 RCU 保护**：migration 016 绑定任务描述 / 验收标准；启动、晚到投影与 Action 门禁拒绝旧认知，完成后规格变化要求全量重准备。真实过时进程经共享 finalizer 停止并释放 pin / Worktree，不花重试或暂停；无关提交不取消 Reader，旧无绑定 Prep 升级后重准备一次。
- **验收**：53 个测试文件 / 258 个用例、覆盖率与 release 门禁通过；补齐窗口 / 缺失证据 / 重放、动态及手动准入、热配额、真实进程回收、升级和 claim / startup / late-result 回归。M3–M5、B1–B3 全部归档，TODO 仅保留按需生态封装；未创建新 Tag。

---

## 未发布 — B2 四组工作流对照（2026-12-06）

- **可重复实验**：Baseline / Eager / Selective / Deferred，链 / 扇出 / 混合变更，以真实 Supervisor、子进程和隔离 Git Worktree 验证 archived / deferred 输入及最终内容；错误内容使实验失败，汇总 raw B1 指标与时延范围。
- **测量边界**：36 次受控工作流全部正确；Eager 并非普遍提速，Selective 的重算减少也不保证墙钟收益。程序 Worker 不伪报 Token / 成本，不包含 QA / 审批 / delivery，结果与复现方式见 `benchmarks/README.md`。
- **验收**：50 个测试文件 / 247 个用例、覆盖率及 release 门禁通过。B2 已从 TODO 移除，动态有界控制 B3 待完成；无新 Tag。

---

## 未发布 — B1 工作流指标（2026-12-06）

- **可复算指标**：只读 CLI / RPC / 离线查询阶段耗时、真实端到端交付、上报 Token / 成本、复用 / 失效 / 返工 / 取消及资源峰值；缺失数据为 unknown，采样与统计口径见 `docs/METRICS.md`。
- **独立用量证据**：每 Run / 字段幂等保存首次可信上报，取消胜出、Git 捕获失败和 stdout 崩溃恢复不丢失已上报用量，也不改写终态决定。
- **运行时回归**：资源采样采用 immediate 事务避免竞争升级；被拒绝的 Supervisor 不得停止已选 owner 的 Worker。49 个测试文件 / 245 个用例与 release 门禁通过。

B1 已完成；四组 Worker 对照与有界推测策略 B2–B3 仍在 `TODO.md`，未创建新 Tag。

---

## 未发布 — Milestone 5 Artifact DAG 与局部重准备（2026-12-06）

- **不可变产物图**：稳定逻辑键、版本 heads、精确 Artifact 输入边与 inline Read Set 归属；文件 / 目录成员 / 契约哈希及跨版本环检测，旧全量清单兼容。
- **选择性复用与过时保护**：逐产物验证、保守契约 / 缺失声明检查、传递失效与外部消费者结果撤销；保留版本记录独立 source / validated Snapshot，Action 输入绑定当前不可变版本。
- **实际局部交付**：持久化失效子图和 expectedHeads，Prep 接收 SHA-256-verified retained bytes，只替换失效版本；启动 / 激活 / 晚到报告重验，拒绝后终结 Run 并释放 pin，引用与 GC 互斥保护。
- **验收与升级**：追加 migration 015；48 个测试文件 / 237 个用例、build/typecheck/lint/覆盖率及 release 门禁（OpenCode / DeepSeek Harness 真实 Coding → QA smoke）通过，覆盖多轮局部重算、实际 Action / deferred 内容、外部传播、原子回滚、晚到结果、启动竞争、重启及 GC。Preparation / Worker Skills 已更新并校验，详细契约见 `docs/ARTIFACTS.md`。

M5.1–M5.4 已完成，未创建新发布 Tag；推测测量与优化 B1–B3 仍保留在 `TODO.md`。

---

## 未发布 — Milestone 4 安全集成与交付（2026-12-06）

- **独立集成领域**：持久化请求、不可变候选 / CI、精确审批及交付意图；CLI / RPC `integration request/status/list/approve` 与离线总览。同目标 action/integration 上游按匹配 source 版本交付后解锁，支持逆序请求与多目标。
- **版本与工作区门禁**：source / QA / 验收规格 / 依赖图绑定；隔离候选执行显式 CI argv，失败或修改 tracked 内容不能通过。目标 / 源变化拒绝旧审批，冲突升级人工；首版仅交付未 checkout 的本地分支，主工作区必须 clean，不修改用户索引 / 文件或 push。
- **原子交付与恢复**：持久化 intent、Git 单事务 target CAS + receipt、原子 Snapshot / DONE 投影；互斥 RPC 写入与 Worker 结果。SIGKILL 后按 receipt 和 durable CI exit 恢复，不能仅凭目标值相等认定成功。
- **验收与升级**：追加 migrations 013–014；46 个测试文件 / 222 个用例、build/typecheck/lint/覆盖率及 OpenCode / DeepSeek Harness 真实 smoke 通过，覆盖冲突、脏工作区、失败 CI、精确审批、逆序 / 多目标及 4 个真实 SIGKILL 窗口。新增 Integration Skill 与 `docs/INTEGRATION.md`；旧 QA 缺少规格绑定时先重新 QA。

M4.1–M4.5 已完成，未创建新发布 Tag；后续 Artifact DAG 与测量优化保留在 `TODO.md`。

---

## 未发布 — Milestone 3 自动 QA / Repair 与结果版本保护（2026-12-06）

- **自动工程循环**：默认关闭的 QA→Repair→Re-QA，共享准入和容量配额；持久化独立预算、退避及 pause / resume / reset。完整 QA 缺陷传给提交绑定的 Repair 输入与 Skill；非法自动 QA 报告记 INCONCLUSIVE，手动 QA 保留退出码回退。
- **结果版本保护**：记录 Action 依赖提交和依赖边；上游变更时传递失效未集成结果，撤销旧 QA / Completion，禁止晚到结果推进。显式 `task redo` 在 Worker 停止后清空旧 head / Prep 并重算；升级时未知依赖输入保守失效。
- **验收**：追加 migration 011–012；42 个测试文件 / 198 个用例、build / typecheck / lint / 覆盖率与 OpenCode / DeepSeek Harness 真实 smoke 通过，覆盖依赖链实际消费、预算边界、原子回滚、取消、重复恢复、真实 SIGKILL 与一万层输入闭包。

M3.1–M3.5 已完成，未创建发布 Tag；安全集成与交付仍属于 Milestone 4。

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
