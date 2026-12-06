# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成记录见 `RELEASE_NOTE.md`。生态入口使用说明见 `docs/ECOSYSTEM.md`。
> 策略：以 **Core + Supervisor Daemon** 为基座，CLI、MCP、dsh-plugin 与 Hooks 保持薄封装。

---

## 实施范围与验收

以 `0.5` 为基线，本轮按用户要求收尾三项生态入口，分别按需启用。每项先固化行为回归，通过全量测试、覆盖率与 release 门禁后提交。

外围入口复用 `RPC_METHODS`、Runtime daemon discovery 与只读 `event.wait`（见 `docs/RPC.md`），不得重新实现业务状态机或隐式扩大写操作 / 审批授权。

---

## 生态封装（已完成）

- [x] **Harness Hooks 模板**：`examples/hooks/issueq-events.mjs` 提供只读事件查询与可重放 seq，提示 `QA_FAILED` / 当前 `WAITING_APPROVAL`。
- [x] **`packages/mcp`**：标准 MCP stdio Tools、显式写方法开放与可选事件通知，复用 Protocol Schema、Runtime 发现及 typed Client。
- [x] **`packages/dsh-plugin`**：对接 dsh `0.2.2-rc.5` 的实际 Cordis / ToolsService，复用同一工具映射与 Schema，随插件卸载注销。

当前无剩余实施待办；新的宿主适配仅在实际需要时追加。
