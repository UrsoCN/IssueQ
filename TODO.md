# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成记录见 `RELEASE_NOTE.md`（Milestone 0–2 / Tags `0.1`–`0.3`；P1 / P2 Review 与运维补强 / Tag `0.4`；Milestone 3–5 / 未发布）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

---

## 实施顺序与验收

以 0.4 为基线，先完成自动工程闭环，再实现安全交付与认知产物优化。以下只保留未完成任务；完成后移入 `RELEASE_NOTE.md`。每项先固化行为回归，里程碑通过全量测试、覆盖率与 release 门禁后提交。

## 推测测量与优化（原 Phase 6，贯穿上述里程碑）

- [ ] **B1 — 工作流指标**：记录阶段耗时、端到端交付时间、Token / 成本、复用 / 返工 / 取消量和资源峰值，持久化并提供机器可读查询。
- [ ] **B2 — 四组对照实验**：在 `benchmarks/` 实现 Baseline / Speculative Eager / Selective / Deferred，重复测量链、扇出和混合变更场景；核对结果内容与成功率，区分调度微基准和实际 Worker 收益。
- [ ] **B3 — 预算与过时推测控制**：基于已测得的准备成本和失效概率动态调配 Budget，取消过时推测并复用现有 pin / Worktree / Ref GC；有确定性规则、预算边界和收益回归。

---

## 生态封装（按需启动，不阻塞 Core 演进）

- [ ] **Harness Hooks 模板**：提供事件游标注入脚本示例（在 Coding Agent 空闲或工具调用后提示 `QA_FAILED` / `WAITING_APPROVAL`）
- [ ] **`packages/mcp`（MCP Server 薄适配层）**：直接复用 `packages/protocol` 的 Zod Schema 与 `DaemonClient` 注册 MCP Tools 与事件通知
- [ ] **`packages/dsh-plugin`**：复用同一套 `DaemonClient` 与 Schema 接入插件宿主
