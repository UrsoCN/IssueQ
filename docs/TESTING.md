# IssueQ 测试与 TDD 工作流

IssueQ 的确定性规则通过快速测试驱动开发，SQLite、Git 和进程边界通过集成测试与 E2E 验证。测试预期来自验收条件和架构约束；修改行为前，先写能复现问题的测试并确认它因目标行为失败。

## 测试分层与入口

| 层级 | 文件命名 | 运行入口 | 加载方式 |
| --- | --- | --- | --- |
| 单元测试 | `*.unit.test.ts`、`*.unit.test.mjs` | `pnpm test:unit` | Vitest 将 `@issueq/*` 映射到源码 |
| 集成测试 | `*.integration.test.ts` | `pnpm test:integration` | 源码 + 真实 SQLite、Git、Socket 与子进程 |
| CLI E2E | `*.e2e.test.ts` | `pnpm test:e2e` | 自动构建，再通过 Node 执行 `dist/bin.js` |
| 本地全量检查 | 上述全部 | `pnpm test` | 自动构建并运行三个 project |
| 真实 Harness 联调 | `scripts/agent-smoke.mjs` | 见下文 | 实际 Harness 与模型 API，显式配置启用 |

将纯状态转换、DAG 算法、优先级和资源配额放在单元测试中；事务、快照持久化和 runtime 协作放在集成测试中。CLI E2E 保留完整主流程、错误信封和崩溃恢复，用于验证构建产物及跨进程行为。

QA 回归测试遵循 `DESIGN.md` 的现有契约：优先使用有效结构化报告，缺失或无效报告时回退到退出码；超时、取消、崩溃等无法得到有效结论的情况记录 `INCONCLUSIVE`。
显式启用的自动 QA 要求有效结构化报告；报告缺失或非法时即使退出码为 0 也记 `INCONCLUSIVE`，使用独立基础设施重试预算。手动 QA 保留退出码回退兼容性。完整 `defects` / `details` 从报告文件或 CLI stdout 持久化，崩溃恢复不丢失缺陷。
有效结构化 verdict 在与非零进程退出码冲突时仍优先；AgentRun 保留真实退出状态。QA 更新 Task / Completion 前还必须匹配当前 headCommit 与有效 attempt，过期 QA 记为 STALE 并保留 reportedVerdict。模拟 QA_PENDING 的 fixture 必须显式设置被验证的 headCommit。

## 日常开发循环

```bash
# 持续运行源码测试，修改 src 后无需手动 build
pnpm test:watch

# 聚焦一个行为或一个文件
pnpm test:watch packages/core/test/state-machine.unit.test.ts
pnpm test:unit -t "repeated acquisitions"
pnpm test:integration packages/core/test/validator.integration.test.ts

# TS 测试、fixture 与 Vitest 配置的类型检查
pnpm typecheck:test
```

1. **Red**：将一个验收条件写成测试，先运行目标用例，确认失败原因是目标行为不成立，而不是配置、构建或导入错误。
2. **Green**：按 schema-first 约定从 protocol 到 core，再到 runtime、CLI，实现让目标用例通过的最小改动。
3. **Refactor**：在测试保持通过时整理代码，补充必要的事务、持久化或进程边界验证。
4. **验证里程碑**：运行 `pnpm test:ci`；提交前按仓库约定运行 `pnpm release`，仅暂存当前改动并提交。

例如开发 QA/Repair 自动闭环时，先验证同一 QA 失败事件重放不会创建两个 Repair 任务，再验证 runtime 自动调度，最后验证 CLI 可查询结果。预期值应独立表达契约，避免从实现的状态转换表推导测试答案。

`pnpm typecheck` 同时检查生产源码和 TS 测试。`tsconfig.test.json` 使用源码路径映射、`noEmit`，覆盖各包的 TS 测试、共用 helper 和 Vitest 配置；`.mjs` 脚本测试通过 Vitest 执行。

## 异步行为与资源清理

- 使用 `test/helpers.ts` 的 `createTestScope()`：创建临时目录或打开 Service 后立即注册清理；teardown 逆序执行所有清理，即使某项失败，也会继续并报告错误。
- 使用 `createTestGitRepo()` 创建独立的临时 Git 仓库。测试仓库固定 Git 身份，并禁用个人签名与全局 hooks 对测试的影响。
- Supervisor 在启动前注册 `scope.defer(() => supervisor.stop())`；测试直接创建的孤儿子进程也必须注册清理。先关闭数据库、进程与 Socket，再删除目录。
- 使用共用 `waitFor(read, predicate, timeoutMs, description)` 等待可观察状态。到期会报告最后状态；内部等待时间应短于外层测试超时，为清理留出时间。
- 乱序调度和推测准备使用 `ControlledAdapter`。通过 `complete(taskId, role)` 明确决定 Worker 完成顺序，并在放行下一步前验证当前 Task、Completion Buffer 或运行状态。
- 时间相关的纯规则使用显式时钟参数，如 `nowMs`。Socket、进程退出、SIGTERM / SIGKILL 与崩溃恢复使用真实进程和真实时间。

## Review H1 输出与传输回归

`stdout-tail.unit` 验证按字节裁剪和跨 chunk UTF-8；`output-capture.integration` 验证超过 256 KiB 的末行报告 / 用量及真实日志、报告 IO 故障；`transport.integration` 验证断连即失败、请求 / 响应 UTF-8、响应 ID、1 MiB 帧限额、长连接停机和二次错误隔离。`qa-crash.e2e` 在大输出后真实 SIGKILL，复核 bounded durable stdout、完整 QA 缺陷与用量恢复。

## Review H2 定向恢复与迁移回归

`migration-concurrency.integration` / `migration.e2e` 验证迁移锁内复查、真实双进程新库/0.3 升级、失败连接关闭、派生旧终态恢复标记与热路径 EXPLAIN 索引命中；`recovery-cleanup.integration` 验证已清理历史不产生 Git 删除/诊断、真实目录和残留注册清理、live pin 一次释放、成功/未知/占用 Worktree 保护及已知 Task Ref 修复。千级路径与 Ref 批量查询保留 active owner 保护。

调度测试分别等待持久化 Completion 与异步 finalizer 释放槽位，不以 `activeRuns` 的数据库终态代替资源清理完成。

## Review H3 写屏障与边界回归

`mutation-barrier.integration` 用可控屏障验证后台 tick / 已认领 build / 在途 watchdog 排空、drain 中新建 finalizer、不自等待的真实 delivery、冻结期间只读查询与 Worker 成功 / 错误投影隔离、异常解锁及长维护后的健康租约续期。Prep 回归拒绝绝对 / 相对逃逸和文件 / 目录 symlink 外跳，并接受受管理归档与内部链接；validator 验证根目录契约文件 / 显式契约哈希变化，metrics 固定时钟验证失败 / 过期 CI 不累加审批等待，GC 对真实损坏 checkout 保护并继续其他候选。

## 覆盖率与 CI

```bash
pnpm test:coverage  # 单元 + 集成测试，生成源码覆盖率
pnpm test:ci        # build + 全部 typecheck + lint + 全部测试 + 覆盖率门槛
```

报告位于 `coverage/index.html`，机器可读摘要位于 `coverage/coverage-summary.json`。配置显式包含全部生产源码，未被测试加载的文件也会出现在报告中。CLI 子进程的覆盖率不会自动合并进 Vitest，因此 CLI 源码的低覆盖率需要结合 E2E 结果判断。

当前全局门槛为 statements / lines / branches 65%、functions 85%；状态机、scoreboard 和 validator 有独立且更高的门槛。门槛建立在现有基线上，新行为应补充对应分支测试，避免通过排除文件或降低门槛解决回归。

GitHub Actions 在分支 / Tag push、PR 和手动触发时使用 Ubuntu Linux、Node 22、完整 Git 历史与 Tags、冻结锁文件安装，运行 `pnpm test:ci` 和 `ISSUEQ_SMOKE_PLATFORM=none pnpm release --dry-run`，并上传覆盖率报告。CI 不注入真实 Harness 的凭据；真实联调通过下面的显式入口执行。

## Smoke 回归与真实联调

`scripts/test/agent-smoke-support.unit.test.mjs` 是 smoke 支撑代码的本地回归测试：使用伪造凭据和模拟的版本探测、执行函数，验证配置优先级、应用版本、隔离、脱敏、用量解析和 release 错误传播。它属于日常单元测试。

真正的联调入口是 `scripts/agent-smoke.mjs`：让实际 Coding Worker 修复一个有失败测试的临时项目并提交，再让独立 QA Worker 输出报告；同时验证提交 / Ref、工作区隔离及资源释放。

```bash
pnpm build
node scripts/agent-smoke.mjs --check
node scripts/agent-smoke.mjs --platform opencode
node scripts/agent-smoke.mjs --platform deepseek-harness
```

`--check` 只检查配置与应用版本，不请求模型。真实联调需要 `DEEPSEEK_API_KEY` 与支持的应用；缺少前提时记录 `SKIPPED`。`pnpm release` 和 `pnpm release --dry-run` 都会运行已配置且可用的真实 smoke；`--dry-run` 仅禁止版本写入，仍会产生 API 用量。已启动的 smoke 失败会阻止版本同步。

### Review R5 Preparation failure regressions

`packages/runtime/test/preparation-errors.integration.test.ts` covers missing / malformed / invalid reports, wrong snapshot / eager hash, unreadable artifacts, invalid Git commit / file mapping, checkout failure, unsupported no-worktree / non-Git Prep, tracked source modification, explicit empty reports and durable artifact archiving.

### Review R6 故障窗口与原子性

- `packages/core/test/run-effects.integration.test.ts`：在 Snapshot / Completion / Task / Prep Read Set / QA 推进注入 SQLite 故障，确认 Run、事件、各投影和 pin 整体回滚；重放一次且不覆盖新 attempt。
- `packages/runtime/test/recovery-effects.integration.test.ts`：重开旧终态不一致数据库、无输出旧 Run 与主工作区新提交隔离、暂停调度时恢复 Prep 验证、checkout 后异常补偿、PID 落库前禁止实际命令、PID 已落库但尚未 activate 的取消竞争。
- `packages/runtime/test/crash-windows.e2e.test.ts`：真实子进程在 Worktree 创建、bootstrap 创建、PID 落库、Worker 退出、提交捕获、事务中 Run / Completion / Task 更新后主动 SIGKILL；两次重启验证无活跃孤儿、pin、重复 Completion / Snapshot。
- 故障 E2E 在当前 Linux 环境实测；macOS 路径尚未实测，Windows 不承诺等同进程组行为。测试使用可回收的临时仓库和 bootstrap IPC 屏障，不需要模型凭据。

### 0.4 运维和进程回归

- `migration.integration.test.ts` 使用 Tag 0.3 的 SQL fixture，验证带数据升级至 migration 010、旧 Read Set 别名、事件 cursor 和反复重开。
- `singleton.e2e.test.ts` 同时启动两个真实进程，验证无锁 / 陈旧锁均只有一个 owner；stale reaper 在 SQLite immediate 事务内串行检查锁，不能删除新 owner 的锁。
- `process-group.integration.test.ts` 在 Linux 验证 leader 先退出、SIGTERM 忽略子进程以及 bootstrap 提前退出窗口，确认终结前已清理整个原进程组。主动脱离进程组的后台服务不属于受支持的 Worker 行为。
- `maintenance.integration.test.ts` 验证诊断、保留目录容量、受 pin / Artifact / 未提交修改保护的 GC 和幂等清理。`action-input` / `action-artifacts` 用真实文件证明下游消费上游输入和 Prep 产物。

0.4 的受验证运行平台是 **Linux / Node >=22**。macOS 尚未纳入发布门禁，Windows 不支持同等进程组恢复保证；不将未实测平台列为通过。

### 自动 QA / Repair 首批回归

`automation.unit` / `automation.integration` 验证独立预算、退避、原子认领回滚、重放及暂停 / 重置约束。`automatic-workflow.integration` 验证完整循环、持续缺陷、非法报告、取消与多次恢复、旧 QA 取消、保留工作区容量和 Repair 实际消费持久化缺陷，以及依赖下游实际消费修复后的输入。CLI E2E 验证在线 / 离线状态、控制与 redo；`qa-crash.e2e` 在真实 SIGKILL 后验证 stdout 的完整缺陷恢复；`automatic-workflow-crash.e2e` 验证实际 QA 进程被杀后，只消费一次基础设施预算并恢复调度。

`core` / `runtime` 的 `result-validity.integration` 覆盖上游发布与传递失效原子回滚、晚到 QA / 执行结果、依赖边变化、陈旧 Worker 停止、显式重做与旧 Prep 丢弃、升级时未知输入保守失效、终态 Run 输入恢复和一万层依赖闭包。42 个测试文件 / 198 个用例通过，完整 Milestone 3 仍不代表已实现安全集成交付。
