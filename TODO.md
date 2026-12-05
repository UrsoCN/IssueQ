# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成里程碑记录见 `RELEASE_NOTE.md`（Milestone 0 / Tag `0.1`、Milestone 1 / Tag `0.2`、Milestone 2 / Tag `0.3` 已归档）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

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
