# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成记录见 `RELEASE_NOTE.md`（Milestone 0–2 / Tags `0.1`–`0.3`；P1 / P2 Review 与运维补强 / Tag `0.4`；Milestone 3–5 与 B1–B3 / Tag `0.5`）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

---

## 实施顺序与验收

以当前 Tag 0.5 为基线，核心能力（Milestone 3–5 与 B1–B3）已完成；在启动外围生态封装前，先完成核心 Review 加固（P0 稳定性/正确性 → P1 热路径效率 → P2 封装底座接口）。以下只保留未完成任务；完成后移入 `RELEASE_NOTE.md`。每项先固化行为回归，里程碑通过全量测试、覆盖率与 release 门禁后提交。

### Review 实施分组

新 Review 的方向与当前仓库相符，按以下依赖顺序推进；外围生态任务仍按需启动，不自动纳入本轮。

1. **H2 恢复与数据库底座**：残留资源定向恢复、并发迁移复查、追加 migration 017 索引；验证反复重启不产生重复清理或虚假诊断。
2. **H3 写屏障与边界正确性**：覆盖 Integration build / Scheduler tick，统一只读分类；Prep 真实路径 containment（含 symlink）、根目录契约检查、失败集成耗时与损坏 Worktree GC。
3. **H4 热路径与启动竞态**：Snapshot / Git 去重、批量有效性检查、缓存与轮询、claim 后状态重验、Prep 提示与单例退避。缓存须验证同进程及其他 SQLite 连接写入后的失效，不以缓存牺牲新鲜性。
4. **H5 共用 RPC 与发现接口**：schema-first 强类型 Catalog、只读查询补全和 runtime daemon discovery；启动入口可由调用者提供，runtime 不依赖 CLI 包。
5. **H6 事件等待与客户端接入**：有界长轮询、游标 / 过滤 / 超时 / 断连取消与无丢失唤醒，接入 CLI `run wait`；查询不隐式推进持久化游标。

每组先运行可复现目标问题的失败回归，再验证修复、全量覆盖率与 release 门禁并提交。`net.Server` 不使用 HTTP Server 专属的 `closeAllConnections()`：显式跟踪 Socket 并在停机时关闭。写屏障等待必须避免把发起屏障的操作自身纳入等待而形成死锁；长轮询也不占用写屏障。

---

## 核心 Review 加固（外围封装前置）

### P0：稳定性与正确性

- [ ] **Daemon 启动恢复清理去雪崩**：优化 `SupervisorDaemon.recoverOrphanRuns()`（`packages/runtime/src/supervisor.ts`），仅对实际残留的未释放 `snapshot_pins`、磁盘/Git 实际存在的临时 worktree 以及不一致的 task ref 执行清理与同步，避免每次重启对全部历史 terminal run 触发无效 `git worktree remove`、全库扫描与虚假 `RUNTIME_DIAGNOSTIC` 刷屏
- [ ] **SQLite 迁移并发安全**：在 `runMigrations()`（`packages/core/src/db.ts`）的 `IMMEDIATE` 事务内二次检查 `schema_migrations`，防止并发 `openDatabase()` 重复执行非幂等 `ALTER TABLE`
- [ ] **写屏障全覆盖与只读白名单收敛**：让 `exclusiveMutation()`（`packages/runtime/src/supervisor.ts`）同时等待进行中的 `IntegrationCoordinator.build()` 与 `SchedulerLoop.tick()`；消除重复的只读 RPC 白名单并补齐 `task.dep.list` / `task.dep.check` / `completion.list`
- [ ] **边界正确性与安全收口**：
  - `readStructuredPrepManifest()` 校验证实归档源路径位于 `entry.workspace` 或 `artifactsDir` 内，防止 Prep 清单路径穿越读取宿主机任意文件
  - `SnapshotValidator`（`packages/core/src/validator.ts`）修复 `resourceKind === "directory"` 且 `resourceUri === "."` 时拼出 `"./"` 导致保守契约检查失效的问题（统一复用 `matchesBoundary`）
  - `WorkflowMetrics`（`packages/core/src/metrics.ts`）根据 `INTEGRATION_VALIDATED` 的 `payload.status` 区分 `approval_wait` 与 `terminal`，防止失败/过期集成无限累计等待时长
  - `collectGarbage()`（`packages/runtime/src/maintenance.ts`）对候选 worktree 的 Git 状态检查加 `try/catch`，防止单个损坏 worktree 阻断整个 GC

### P1：热路径效率与扩展性

- [ ] **SQLite 关键索引补齐（Migration 017）**：补充 `run_finalizations(created_at, run_id) WHERE applied_at IS NULL`、`snapshot_pins(snapshot_id) WHERE released_at IS NULL`、`qa_runs(agent_run_id)`、`qa_runs(status)`，并优化 `snapshots` / `integrations` 上热路径 `json_extract` 扫描
- [ ] **Snapshot 零冗余解析与重复 Git 扫描消除**：`acquireSnapshot` / `releaseSnapshot` 改查标量列避免每次读取反序列化与全量 Zod 校验仓库文件表；消除 `createSnapshot` 三重 parse 与 `startPreparationRun` 重复 `captureGitFileHashes`
- [ ] **调度 Tick 热路径优化**：
  - `reconcileResultValidity()`（`packages/core/src/service.ts`）单次遍历共享预加载的 `tasks` / `edges` / `artifact_heads`（或按变更修订号跳过），消除每 500ms tick 的 `O(T² + T·E + T·A)` 全表扫描
  - `metrics.sampleResources()` 与 `speculation.record()` 内存缓存上次已落盘值，未变化时不再开启 `.immediate()` 写事务
  - `loadConfig()` 按 `(mtimeMs, size)` 缓存解析结果；按 `db` 实例 `WeakMap` 缓存 `PRAGMA table_info` / `sqlite_master` 元信息探测
  - `getStorageStatus()` 为递归目录体积统计增加短 TTL 缓存或按需选项，避免外围轮询 `workflow.status` 引发大量 `lstat` syscall
- [ ] **运行期细节补强**：`acquireSingletonLock` 空锁重试增加短暂退避；为 `CliAgentAdapter` 与自动调度补充 `prep` / `reprepare`（`ISSUEQ_PREP_MANIFEST_PATH` / `ISSUEQ_REPREPARE_INPUT_PATH`）指令提示；`startPreparationRun` / `startActionRun` 在异步 `await` 后重读最新 `task.status`；优化 `issueq run wait` 避免每次轮询发起双 RPC 连接

### P2：外围封装底座准备

- [ ] **强类型 RPC Catalog（`@issueq/protocol`）**：沉淀统一的 `RPC_METHODS` 注册表（含 `inputSchema` / `outputSchema` / `readonly`），统一驱动 `SupervisorDaemon` 分发、`DaemonClient` 端到端类型推导、CLI 与未来 MCP Tool 自动注册
- [ ] **下沉 Daemon 发现与自启动能力至 `@issueq/runtime`**：将 `packages/cli/src/daemon-launcher.ts` 中的 `detectWorkspaceRoot` / `getRunningDaemonClient` / `ensureDaemonRunning` 抽象到 `@issueq/runtime`，供 CLI、`packages/mcp` 与 `packages/dsh-plugin` 共享
- [ ] **事件长轮询 / 等待机制（`event.wait`）**：在 `SupervisorDaemon` 增加事件广播与 `event.wait({ since, cursor, types, timeoutMs })`，支撑 MCP 事件通知、Harness Hooks 与高效 `run wait`
- [ ] **补齐外围常用只读 RPC**：暴露 `run.list`、`task.preparation.get` 与 `integration.prerequisites`

---

## 生态封装（按需启动，完成上述核心加固后推进）

- [ ] **Harness Hooks 模板**：提供事件游标注入脚本示例（在 Coding Agent 空闲或工具调用后提示 `QA_FAILED` / `WAITING_APPROVAL`）
- [ ] **`packages/mcp`（MCP Server 薄适配层）**：直接复用 `packages/protocol` 的 Zod Schema 与 `DaemonClient` 注册 MCP Tools 与事件通知
- [ ] **`packages/dsh-plugin`**：复用同一套 `DaemonClient` 与 Schema 接入插件宿主
