# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成记录见 `RELEASE_NOTE.md`（Milestone 0–2 / Tags `0.1`–`0.3`；P1 / P2 Review 与运维补强 / Tag `0.4`）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

---

## 实施顺序与验收

以 0.4 为基线，先完成自动工程闭环，再实现安全交付与认知产物优化。以下只保留未完成任务；完成后移入 `RELEASE_NOTE.md`。每项先固化行为回归，里程碑通过全量测试、覆盖率与 release 门禁后提交。

## Milestone 3 — 自动 QA / Repair（原 Phase 4）

- [ ] **M3.3 — 下游结果版本有效性**：记录执行依赖版本；上游提交或依赖边变化后，未集成的执行中 / 已完成下游结果保守失效，阻止旧 QA 和旧结果交付，提供明确重做路径。
- [ ] **M3.5 — 闭环验收**：有依赖任务自动 Coding → QA → Repair → Re-QA；覆盖持续缺陷、INCONCLUSIVE、配额竞争、取消、旧结果晚到、反复重启和真实进程故障窗口。

## Milestone 4 — 安全集成与交付（原 Phase 5）

- [ ] **M4.1 — Integration 领域与接口**：独立持久化请求、候选、验证、审批与交付状态；CLI / RPC `integration request / status / list / approve`，按 integration 依赖顺序退休。
- [ ] **M4.2 — 隔离候选与版本门禁**：从明确的目标 Ref 构建 Merge Candidate；校验任务当前提交、执行依赖版本和上游交付版本；主工作区 clean 保护，冲突报告与修复 / 人工路由。
- [ ] **M4.3 — 候选 CI 与审批**：在独立工作区验证 candidate，审批绑定 source / target 基线 / candidate / CI 结果；目标或源版本变化使旧审批失效，默认保留人工审批边界。
- [ ] **M4.4 — 原子交付与恢复**：比较旧值更新目标 Ref，持久化 Git 副作用意图；恢复目标更新与数据库投影之间的崩溃窗口，发布 repository Snapshot 并解锁下游，重复执行不得重复集成。
- [ ] **M4.5 — 集成验收与指南**：新增 `skills/issueq-integrate/SKILL.md`；覆盖逆序完成、多目标 / 目标移动、冲突、CI 失败、脏工作区、重复审批和 SIGKILL 恢复。

## Milestone 5 — Artifact DAG 与局部重算（原 Phase 3）

- [ ] **M5.1 — 产物身份与依赖建模**：稳定逻辑键、不可变版本、明确的 Read Set 归属与 Artifact → Artifact 边，环检测及旧清单兼容；采用文件 / 目录 / 契约哈希，外部代码图按需接入。
- [ ] **M5.2 — 选择性失效**：按变更资源传播失效子图，为每个产物记录有效输入版本；缺失依赖声明或边界不确定时保守失效，禁止静默复用旧认知。
- [ ] **M5.3 — 局部 Reprepare 与交付**：只重算失效子图并复用未受影响版本；Action 清单组装有效产物，验证 / 重算 / GC / 启动竞争仍满足原子性与引用保护。
- [ ] **M5.4 — 行为验收与 Skill 更新**：覆盖两份独立产物、传递失效、契约边界、deferred 刷新、多轮重算及重启；更新 Preparation / Worker 指南并验证实际消费内容。

## 推测测量与优化（原 Phase 6，贯穿上述里程碑）

- [ ] **B1 — 工作流指标**：记录阶段耗时、端到端交付时间、Token / 成本、复用 / 返工 / 取消量和资源峰值，持久化并提供机器可读查询。
- [ ] **B2 — 四组对照实验**：在 `benchmarks/` 实现 Baseline / Speculative Eager / Selective / Deferred，重复测量链、扇出和混合变更场景；核对结果内容与成功率，区分调度微基准和实际 Worker 收益。
- [ ] **B3 — 预算与过时推测控制**：基于已测得的准备成本和失效概率动态调配 Budget，取消过时推测并复用现有 pin / Worktree / Ref GC；有确定性规则、预算边界和收益回归。

---

## 生态封装（按需启动，不阻塞 Core 演进）

- [ ] **Harness Hooks 模板**：提供事件游标注入脚本示例（在 Coding Agent 空闲或工具调用后提示 `QA_FAILED` / `WAITING_APPROVAL`）
- [ ] **`packages/mcp`（MCP Server 薄适配层）**：直接复用 `packages/protocol` 的 Zod Schema 与 `DaemonClient` 注册 MCP Tools 与事件通知
- [ ] **`packages/dsh-plugin`**：复用同一套 `DaemonClient` 与 Schema 接入插件宿主
