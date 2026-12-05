# IssueQ 近期实施计划（TODO）

> 架构与接口约定见 `DESIGN.md`，已完成记录见 `RELEASE_NOTE.md`（Milestone 0–2 / Tags `0.1`–`0.3`；P1 / P2 Review 与运维补强 / Tag `0.4`）。
> 策略：优先以 **Core + Supervisor Daemon + CLI (`--json`) + Skills** 跑通最小闭环，严格保持交互层薄封装，为后续 MCP / dsh-plugin 留出平滑扩展面。

---

## 工程 Review 建议（2026-12-05）

> 审查基线：`e130ee0`（Tag `0.3`）。`pnpm release --dry-run` 的 build / typecheck / lint / test 全部通过，12 个测试文件、45 项测试通过。
> 以下区分「已复现」与「静态审查」；已复现项来自临时 Git 仓库中的 5 组场景检查，当时尚未加入正式测试套件；现已完成下列 P1 修复并固化回归。建议先完成 P1，再扩展 Milestone 3；每项修复均应补上对应的行为回归测试。
> 真实 Agent 补充验证：2026-12-05 使用 `.env` 中的 DeepSeek 凭据，经 OpenCode `1.19.6` / `deepseek-v4-pro` 跑通 Coding → Commit / Ref 捕获 → 独立 QA → `QA_PASSED`，3 个功能测试通过，主工作区保持原状，耗时约 234 秒。可通过 [scripts/agent-smoke.mjs](scripts/agent-smoke.mjs) 显式复跑；该单任务 smoke test 不覆盖 R1~R6 的竞争与故障场景。
> 多入口验证：2026-12-05 在 `ISSUEQ_SMOKE_PLATFORM=all` 下，通过 `pnpm release --dry-run` 成功验证 OpenCode `2.4.5` 与 DeepSeek Harness `0.2.2-rc.5` / `deepseek-flash`，各自完成 Coding → 独立 QA（分别约 14 / 17 秒）；13 个测试文件、57 项本地测试通过。真实 smoke 现按平台、凭据和应用可用性接入 release，配置与失败阻断行为已补回归测试。

### P1 — 状态与执行正确性

- [x] **R1：绑定验证快照与 Action 的实际输入（已复现，已修复）**
  - 落地：migration 004 区分 repository / task_result / dependency_input 快照并持久化 validatedSnapshotId；Runtime 按 action 依赖闭包、拓扑顺序组合提交并锚定输入 Ref，Prep / 验证 / Action 共用任务输入。启动前重验计划及依赖版本，冲突返回 GIT_ERROR；非隔离 Action 无法使用不匹配的输入。
  - 回归：`action-input.integration.test.ts` 验证真实文件消费、两个上游逆序完成、排队期间 Repair 失效和组合冲突；调度回归覆盖传递依赖且排除无关任务结果。
  - 原问题（审查基线）：[validateTaskPreparation](packages/core/src/service.ts#L1392) 对最新 Snapshot 验证，但 [spawnRun](packages/runtime/src/supervisor.ts#L1054) 从主工作区 HEAD 创建 Coding Worktree。复现中 B 在 A 的新提交上准备并进入 `ACTION_READY`，执行时仍读到 A 修改前的文件。
  - 建议：持久化 `validatedSnapshotId` 与对应输入提交，Action 从该提交创建 Worktree 并持有 Snapshot 引用；排队期间上游版本变化时重新验证。Phase 0/1 跳过 Preparation 的任务也应明确使用哪个依赖输入提交。
  - 同时修正全局「最新」的语义：[getLatestSnapshot](packages/core/src/snapshot.ts#L196) 按插入顺序选择结果，而并行任务的提交可能互不包含。区分任务结果快照与依赖输入快照，按依赖闭包生成确定性输入；组合冲突应阻止执行并返回原因。
  - 验收：下游真正读取并使用上游新接口；两个上游分别修改文件、逆序完成时，下游输入包含两者；验证后等待资源期间上游 Repair 不会造成旧计划执行。

- [x] **R2：统一启动准入，防止重复 Worker 与配额绕过（已复现，已修复）**
  - 落地：Scheduler / run.spawn / task.prepare / qa.submit 共用准入，异步操作前以 CREATED Run 原子认领并预留角色、Worktree、speculative 配额；migration 005 约束活跃阶段和 QA 提交唯一性，持久化请求幂等键及输入指纹。三个 CLI 入口支持 --idempotency-key；重用键但改变输入明确拒绝。
  - 回归：`admission.integration.test.ts` 覆盖同任务 RPC / Scheduler 竞争、各角色入口配额、Worktree / speculative 限制、客户端超时重试、能力拒绝、PID 写入失败时取消 Handle 并清理工作区及预留；断开的 RPC Socket 不再使 daemon 崩溃。
  - 原问题（审查基线）：[spawnRun](packages/runtime/src/supervisor.ts#L1013) 在异步 Git / Adapter 操作前读取 Task 状态，没有原子认领；同一 `ACTION_READY` 任务的两个并发 RPC 都能启动成功。直接 `run.spawn`、`task.prepare` 和 `qa.submit` 还使用 `enforceLimits: false`，复现中 coding 上限为 1，实际启动了 2 个 Worker。
  - 建议：Scheduler 与手动 RPC 共用准入路径，先原子认领任务并预留角色 / Worktree / speculative 配额，再启动 Worker；核对 Adapter capabilities。添加适合角色阶段的数据库唯一约束与请求幂等键，启动失败时取消已创建进程并回滚认领和资源预留。
  - 验收：同任务并发启动、Scheduler 与手动 RPC 竞争、客户端超时重试均只产生一个有效 Worker；全部入口遵守配额，失败路径无孤儿进程或残留预留。

- [x] **R3：让取消、超时、完成与恢复共用一次性终结流程（已复现，已修复）**
  - 落地：migration 006 按 runId 记录 Snapshot pin，释放可跨进程幂等重放，匿名释放也不能减掉活跃 owner。Runtime 共用一次性 finalizer，协调完成 / 取消 / 超时竞争；中断的 Run / Task / QA / Completion QA 状态在 Core 单事务更新，进程停止后归还 pin 和配额。
  - 取消 Prep 后 Task 转 BLOCKED（不增加重试次数），显式 task update --status READY 后可重新准备；Graceful Stop 等待启动回滚和终结清理，启动恢复使用相同流程。临时 Prep / QA Worktree 统一清理，已完成 Coding 工作区保留策略仍属 R11。
  - 回归：多读者取消、重复取消、超时晚到回调、完成竞争、正常停止、pin 持久化重开及匿名释放保护。
  - 原问题（审查基线）：[cancelRun](packages/runtime/src/supervisor.ts#L1579) 与 [handleRunCompletion](packages/runtime/src/supervisor.ts#L1456) 都释放 Prep Snapshot；同一快照的两个 Prep 中取消一个后，引用数从 2 降到 0，另一 Worker 仍为 `RUNNING`，旧快照已被标记 `gcEligible`。取消的 Task 仍停在 `PREPARING`，不能继续调度。
  - 建议：以 runId 为所有者记录 Snapshot pin，幂等地终结一次；统一清理进程、Task / Run / QA 状态、Completion QA 状态、Worktree 与配额。明确用户取消 Prep 后 Task 的状态和可恢复方式；Graceful Stop 与重启也遵循相同规则。
  - 验收：同快照多个读者中取消一个仅减 1；重复取消、完成与取消竞争、超时后晚到回调不会多释放；无活跃读者时才允许 GC，Task 不遗留在无 Worker 的执行态。

- [x] **R4：QA 结果必须匹配任务当前提交（已复现，已修复）**
  - 落地：migration 007 持久化 attempt、reportedVerdict 与 Task.currentQaRunId；Core 单事务核对当前提交及有效 attempt 后更新 Task / QARun / Completion。历史 QA 或过期 attempt 记录 STALE 并保留原 verdict；head 变化原子撤销旧 QA，运行异常及取消也通过同一结果入口。
  - 策略：有效结构化报告优先于退出码（包括两者冲突），报告缺失 / 损坏时按退出码回退，超时 / 取消 / runtime error 为 INCONCLUSIVE。当前 Task 必须有明确 headCommit；无任务提交的独立 QA 不推进 Task。
  - 回归：旧提交 PASS / FAIL、同提交 attempt 逆序返回、Repair 后旧 QA 晚到、Completion 一致性、报告与退出码冲突；Git HEAD / 短 ref 被规范为实际提交后再比较。
  - 原问题（审查基线）：[submitQa](packages/runtime/src/supervisor.ts#L1599) 允许显式选择旧提交，[QA completion](packages/runtime/src/supervisor.ts#L1438) 仅检查 Task 为 `QA_PENDING`。对旧提交提交 `PASSED` 报告，能将 headCommit 已变化的任务推进到 `QA_PASSED`。
  - 建议：保留历史提交 QA 的查询能力，但更新 Task 前必须同时检查 targetCommit、当前 headCommit 和 QA attempt；过期结果标记 `STALE`，不覆盖当前 verdict。明确结构化报告缺失 / 损坏、进程非零退出与报告 verdict 冲突时的处理策略。
  - 验收：旧提交 QA、两个并发 QA 逆序返回、Repair 后旧 QA 晚到，都不会放行或否决当前提交；Completion Buffer 与 Task / QARun 保持一致。

- [x] **R5：Preparation 输入与输出失败时返回明确失败（已完成）**
  - 修复：Prep 仅支持已提交 Git Snapshot + 独立 Worktree；完整核对 Git 文件映射，禁止哈希或 checkout 失败回退。Worker 报告必须显式声明 snapshotId / artifacts / read_set，验证 eager 哈希、产物可读性及只读边界，失败原子记录结构化 error 并 BLOCKED；产物归档后才清理临时工作区。
  - 回归：14 个输入、报告、只读与归档用例；有效空报告仍正常进入 Action。
  - 原问题（审查基线）：[readStructuredPrepManifest](packages/runtime/src/supervisor.ts#L427) 将缺失、JSON 损坏和 Schema 错误都转换为空清单；复现中损坏 JSON 的 Prep 被验证为 `ACTION_READY`。另外 [prepareTask](packages/runtime/src/supervisor.ts#L900) 的 Worktree 创建失败会回退主工作区，[ensureInitialSnapshot](packages/runtime/src/supervisor.ts#L393) 的哈希捕获失败会回退空文件映射，实际读取内容可能与声明快照不一致。
  - 建议：区分显式有效的空清单与没有有效报告，核对清单 snapshotId、产物可读性及读取哈希。在 Git 仓库中，快照捕获或隔离工作区创建失败应阻止 Prep，保留结构化错误；合成快照与非 Git 模式应有明确的支持范围。
  - 验收：报告缺失 / 损坏、错误 snapshotId、无效提交、Worktree 创建失败均不会静默进入 Action，也不会在主工作区继续执行 Prep。

- [x] **R6：补齐跨实体事务与崩溃窗口恢复（已完成）**
  - 落地：migration 008 持久化 Run 终结意图，先记录外部捕获阶段与 Run Ref，再以 Core 单事务应用 Run / Task / Completion / Snapshot / Prep / QA / pin；已应用意图幂等重放，事务失败保留待应用决策。
  - 外部窗口：Git checkout 前持久化规划路径；Shell / CLI bootstrap 先登记 PID，收到落库后的 activate 才执行命令，IPC / instance 失联自动停止进程组，并保留不含 argv / 凭据的 PID、退出与中断证据。恢复重放待处理结果、核对旧终态、清理失败工作区和 pin、从当前 Task head 修复 Ref；旧结果不能覆盖新 attempt。
  - 回归：6 个 Core 事务 / 幂等用例、6 个恢复 / 启动窗口用例和 8 个真实 SIGKILL E2E，覆盖 Worker 创建、PID、退出、捕获、Run / Completion / Task 事务中断及反复重启。全量 25 个测试文件 / 125 个用例与覆盖率门槛通过。
  - 原问题（审查基线）：[handleRunCompletion](packages/runtime/src/supervisor.ts#L1267) 先将 AgentRun 标记终态，再发布 Snapshot、写 Completion Buffer、推进 Task，分别提交事务；[recoverOrphanRuns](packages/runtime/src/supervisor.ts#L465) 只扫描非终态 Run。若在中间崩溃，可能留下 `Run=COMPLETED`、`Task=EXECUTING` 且没有 Completion 的状态，重启不会修复。
  - 建议：Git 捕获 / Ref 锚定完成后，通过 Core 的单事务完成 Run / Task / Completion / Snapshot 元数据变更；外部进程启动与 Git 副作用使用持久化意图和可重试补偿。启动时核对跨实体不变量，而不只扫描活跃 Run。
  - 验收：在进程创建、PID 落库、提交捕获、Run 终结、Completion 写入与 Task 推进之间注入故障，重启后无卡死任务、重复 Completion、泄漏 pin 或无法追踪的进程。

### P2 — 完整工作流、可运维性与扩展能力

#### 0.4 执行与验收清单

按以下顺序实施；每项先增加行为回归，再实现、验证并独立提交。

- [x] **复审修复**：持久化 CLI 结构化输出并恢复 QA verdict；在执行授权处重验 Action 输入；修复旧终态 QA 的 Task / Completion 投影。4 个新增回归覆盖真实崩溃、start / activate 竞争和旧状态重开；全量 26 文件 / 129 用例通过。
- [x] **R7.1 / R7.2**：Action 输入清单通过请求对象与 `ISSUEQ_ACTION_INPUT_PATH` 交付；migration 009 保存 SHA-256，执行输入复制并复核产物，刷新 deferred 内容。Worker 指南与 3 个真实文件消费 / 缺失 / 篡改回归通过（全量 27 文件 / 132 用例）。
- [x] **R8.1 / R8.2**：完整配置 Schema、字段错误与 `config validate / show`；配额热更新，其他配置启动时冻结并显示 restartRequired。9 个配置回归及全量 29 文件 / 141 用例通过，规则见 `docs/CONFIGURATION.md`。
- [x] **R9.1 / R9.2**：调度扫描与展示 limit 解耦；批量依赖检查、拓扑 bitset fanout 和事件失效缓存；510 个阻塞任务回归通过。1k / 10k 基准见 `benchmarks/README.md`，10k Tick 约 36ms / 8 次 SQL。
- [x] **R10.1 / R10.2**：协议入口统一仓库相对路径和根目录边界，读取时兼容旧 Read Set；requiredArtifactType 检查当前已验证 Prep 或当前任务结果的 VALID 产物，并返回 blockingReasons。路径 / 根边界 / 缺失、无效及旧版本产物回归通过。
- [x] **R11.1 / R11.2**：EventStore 诊断与 status 阻塞原因；磁盘目录和活跃预留共同约束配额；GC dry-run / apply 按年龄清理终态工作区与 Ref，保护 pin / Artifact / 当前提交 / 未提交修改。4 个行为回归通过，详见 `docs/MAINTENANCE.md`。
- [x] **R12.1 / R12.2**：0.3 SQL fixture 升级与反复重开、两进程单例竞争、3 个进程组清理回归和 config / gc CLI E2E；CI 覆盖所有 push / PR、全量与 release dry-run。Linux / Node >=22 为已验证范围，详见 `docs/TESTING.md`。
- [x] **0.4 发布准备**：设计、升级、配置与运维文档更新；35 文件 / 166 用例、覆盖率、build / typecheck / lint 与 OpenCode / DeepSeek Harness 真实 smoke 通过。`release --prepare 0.4` 同步 6 个包版本为 `0.4.261205`，发布提交与本地 annotated `0.4` Tag；未执行远程推送或发布。

- [x] **R7：把 Preparation 产物真正交给 Action，并保证产物持久可读（已完成）**
  - [buildScheduledInstructions](packages/runtime/src/supervisor.ts#L778) 仅传任务说明，Coding 请求未携带准备清单、有效 Artifact、assumptions 或 deferred refresh 清单；[issueq-worker](skills/issueq-worker/SKILL.md) 也没有消费准备结果的步骤。Preparation 示例使用相对 `.issueq/artifacts/` 路径，而 Prep Worktree 完成后会删除，存在产物路径歧义。
  - 建议：协议中增加明确的 Action 输入清单；Runtime 将产物归档到仓库状态目录，记录内容哈希并检查可读性，向 Worker 传入验证后的清单和必须刷新资源，更新 Worker Skill。
  - 验收：Prep Worktree 删除后，Coding 仍能读取计划并按计划实施；deferred 文件从实际 Action 快照重新读取；替换或丢失的产物会被检测。

- [x] **R8：配置 Schema、错误反馈和生效范围统一（已完成）**
  - [loadConfig](packages/core/src/service.ts#L319) 手工合并 concurrency，对配置解析异常整体回退默认值；一个错误 CLI Adapter 配置会连带丢失用户的其他设置。Scheduler Tick 热更新配额，但 Adapter 和部分调度策略在构造时固定。
  - 建议：在 protocol 定义完整配置 Schema，检查有限非负整数、角色与 Adapter 合法性、租约与心跳关系；区分配置缺失与配置错误。明确哪些设置支持热更新，提供配置校验命令和当前有效配置查询。
  - 验收：无效并发值 / JSON / Adapter 模板返回具体字段错误；有效配置不会被静默替换，运行中修改配置的行为可预测。

- [x] **R9：消除队列截断导致的饥饿，并测量大 DAG 成本（已完成）**
  - [IssueQueue.build](packages/core/src/scheduler.ts#L138) 每种状态先取 500 条，再过滤活跃任务与未满足依赖；前 500 条长期阻塞时，后面的可运行任务无法进入队列。每次 Tick / status 还会重新查询依赖并计算传递 fanout。
  - 建议：用分页或面向可调度候选的查询保证完整性，区分展示 limit 与调度范围；增加 1k / 10k 任务 DAG 基准，再按测量结果缓存图结构与 fanout，利用事件失效缓存。
  - 验收：500 个高优先级阻塞任务之后的可运行任务仍能派发；记录 Tick 延迟、SQL 次数与事件循环延迟，周期扫描不影响租约心跳。

- [x] **R10：统一 Read Set 路径规范，并兑现产物依赖条件（已完成）**
  - [recordPreparedManifest](packages/core/src/snapshot.ts#L413) 在原始 resourceUri 上查哈希，[SnapshotValidator](packages/core/src/validator.ts#L115) 再规范路径，两端可能对 `./src/a.ts` 得到不同结果；根目录边界与 `..` 路径也缺少统一约定。[DependencyChecker](packages/core/src/dag.ts#L274) 只按上游 Task 状态判定，没有检查已持久化的 requiredArtifactType。
  - 建议：在协议 / Core 入口统一仓库相对路径规则，持久化与比较使用同一形式；在 Phase 3 中让 requiredArtifactType 检查指定类型产物的存在、版本及有效状态，未支持前显式拒绝该条件。
  - 验收：等价路径不会无故返工，根边界能检测变更；上游 Task 已准备完成但所需 Artifact 缺失或 INVALID 时，下游仍被阻塞并报告原因。

- [x] **R11：可观测的失败与真实资源占用（已完成）**
  - Scheduler dispatch、validation、Snapshot 发布与部分清理路径吞掉异常，用户难以区分正常等待和持续失败。Coding / Repair 的已完成 Worktree 会保留，但记分板在完成回调开头释放配额；当前 maxWorktrees 主要限制活跃预留，不能限制实际磁盘目录数量。
  - 建议：记录带 taskId / runId / 阶段 / 错误码的结构化诊断，status 显示最近派发失败与阻塞原因；区分活跃槽位、完成后待回收工作区及磁盘占用。接入已有 cleanupExpired / Ref GC 时加入保留策略和受 pin / Artifact 引用保护的 dry-run 清单。
  - 验收：未知 Adapter、Git 失败与清理失败可从状态 / 日志定位；大量连续完成任务后资源统计准确，清理不删除仍被使用的快照和产物。

- [x] **R12：将行为回归与故障测试加入持续检查（已完成）**
  - 现有 E2E 对状态顺序、并发计数与事件覆盖较好，但没有验证下游实际使用上游提交和准备产物。本次审查基线也未包含 `.github/` 工作流。
  - 建议：配置 CI 执行 `pnpm release --dry-run`；把 R1~R5 的复现及 R6 的故障窗口固化为测试，并补迁移升级、旧状态目录重开、单例锁启动竞争、进程组 leader 先退出后的子进程清理测试。平台相关行为至少在 Linux / macOS 上明确验证或声明支持范围。
  - 验收：CI 能检测本次已复现缺陷；真实 Shell / CLI Worker 场景验证输出内容、状态不变量与资源归还，测试失败也能清理临时仓库和进程。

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
