# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成记录见 `RELEASE_NOTE.md`（Milestone 0–2 / Tags `0.1`–`0.3`；P1 / P2 Review 与运维补强 / Tag `0.4`）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

---

## 已完成：0.4 工程 Review（2026-12-05）

审查基线为 `e130ee0`（Tag `0.3`）；P1 / P2 已修复并固化行为回归，随 Tag `0.4` 发布。发布与升级说明见 `RELEASE_NOTE.md`。

### P1 — 状态与执行正确性（R1–R6）

- [x] **R1 — Action 输入一致性**：Prep / 验证 / Action 共用按依赖闭包组合的任务输入，启动与执行授权时重验；覆盖真实文件消费、逆序完成、Repair 失效和组合冲突。
- [x] **R2 — 原子准入与幂等启动**：全部入口统一认领、配额预留与请求幂等键；覆盖重复请求、Scheduler / RPC 竞争和启动失败回收。
- [x] **R3 — 一次性终结与 Snapshot pin**：按 runId 持久化引用所有权，完成 / 取消 / 超时 / 恢复共用终结流程；覆盖多读者、晚到回调及反复释放。
- [x] **R4 — QA 版本门禁**：仅当前提交与有效 attempt 能更新 Task / Completion，旧结果记 STALE；覆盖结果逆序、Repair 晚到和报告 / 退出码冲突。
- [x] **R5 — Prep 失败关闭**：强制真实 Git Snapshot 与独立 Worktree，校验报告、读取哈希及只读边界，产物先归档再清理；无效输入或输出明确失败。
- [x] **R6 — 原子结果与崩溃恢复**：持久化终结意图并单事务投影，PID 登记后才授权执行；真实 SIGKILL 回归覆盖启动、捕获、结果落库及重启重放。

### P2 — 完整工作流与可运维性（R7–R12）

- [x] **R7 — Action 产物交付**：独立输入清单携带 SHA-256 复核的归档产物、assumptions 与刷新的 deferred 内容；覆盖 Prep 清理后消费、产物缺失与篡改。
- [x] **R8 — 配置契约**：统一 Schema、字段错误与 `config validate / show`；配额热更新，其他配置重启生效，详见 `docs/CONFIGURATION.md`。
- [x] **R9 — 完整调度与 DAG 性能**：消除 500 条候选截断，批量依赖检查与缓存 fanout；510 个阻塞任务回归及 1k / 10k 基准见 `benchmarks/README.md`。
- [x] **R10 — 路径与产物依赖**：统一仓库相对路径及根边界；`requiredArtifactType` 检查当前版本的 VALID 产物，缺失或失效时返回阻塞原因。
- [x] **R11 — 诊断、容量与 GC**：持久化失败诊断，实际磁盘目录纳入配额；按保留期清理终态资源并保护引用与未提交修改，详见 `docs/MAINTENANCE.md`。
- [x] **R12 — 升级与持续门禁**：覆盖 0.3 数据升级、旧状态重开、单例竞争、进程组清理及 CLI E2E；CI 执行全量检查与 release dry-run，详见 `docs/TESTING.md`。

发布验收：35 个测试文件 / 166 个用例、build / typecheck / lint / 覆盖率通过；OpenCode 与 DeepSeek Harness 真实 Coding → 独立 QA smoke 通过。已验证平台为 Linux / Node >=22。

---

## Milestone 3（后续阶段规划概要）

Milestone 0~2 均已验收落地，后续按以下顺序细化并推进：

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
