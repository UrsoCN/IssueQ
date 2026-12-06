# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成记录见 `RELEASE_NOTE.md`（Milestone 0–2 / Tags `0.1`–`0.3`；P1 / P2 Review 与运维补强 / Tag `0.4`；Milestone 3–5、B1–B3 与 Review H1–H6 / Tag `0.5`）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

---

## 实施范围与验收

以 `0.5` 为基线，待办只保留按需生态封装；核心交付与 Review 记录均归档到 `RELEASE_NOTE.md`。下一轮按实际宿主需求选择一个入口，不自动同时推进所有外围包。每项先固化行为回归，通过全量测试、覆盖率与 release 门禁后提交。

外围入口复用 `RPC_METHODS`、Runtime daemon discovery 与只读 `event.wait`（见 `docs/RPC.md`），不得重新实现业务状态机或隐式扩大写操作 / 审批授权。

---

## 生态封装（按需启动）

- [ ] **Harness Hooks 模板**：提供事件游标注入脚本示例（在 Coding Agent 空闲或工具调用后提示 `QA_FAILED` / `WAITING_APPROVAL`）
- [ ] **`packages/mcp`（MCP Server 薄适配层）**：直接复用 `packages/protocol` 的 Zod Schema 与 `DaemonClient` 注册 MCP Tools 与事件通知
- [ ] **`packages/dsh-plugin`**：复用同一套 `DaemonClient` 与 Schema 接入插件宿主
