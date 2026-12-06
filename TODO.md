# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成记录见 `RELEASE_NOTE.md`（Milestone 0–2 / Tags `0.1`–`0.3`；P1 / P2 Review 与运维补强 / Tag `0.4`；Milestone 3–5 与 B1–B3 / Tag `0.5`）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

---

## 实施顺序与验收

以当前 Tag 0.5 为基线，核心能力（Milestone 3–5 与 B1–B3）及 Review H1–H4 加固已完成；在启动外围生态封装前，先完成 P2 封装底座接口。以下只保留未完成任务；完成后移入 `RELEASE_NOTE.md`。每项先固化行为回归，里程碑通过全量测试、覆盖率与 release 门禁后提交。

### Review 实施分组

新 Review 的方向与当前仓库相符，按以下依赖顺序推进；外围生态任务仍按需启动，不自动纳入本轮。

1. **H5 共用 RPC 与发现接口**：schema-first 强类型 Catalog、只读查询补全和 runtime daemon discovery；启动入口可由调用者提供，runtime 不依赖 CLI 包。
2. **H6 事件等待与客户端接入**：有界长轮询、游标 / 过滤 / 超时 / 断连取消与无丢失唤醒，接入 CLI `run wait` 并消除每轮双 RPC 连接；查询不隐式推进持久化游标。

每组先运行可复现目标问题的失败回归，再验证修复、全量覆盖率与 release 门禁并提交。写屏障等待必须避免把发起屏障的操作自身纳入等待而形成死锁；长轮询也不占用写屏障。

---

## 核心 Review 加固（外围封装前置）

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
