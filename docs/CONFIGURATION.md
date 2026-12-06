# 配置与生效规则

`.issueq/config.json` 使用 protocol 的 `IssueQConfigSchema`。省略字段使用默认值；文件缺失使用默认配置；损坏 JSON、未知字段、非法角色 / Adapter / 模板占位符会返回 `INVALID_INPUT` 和字段路径，不再静默覆盖其他设置。

```bash
pnpm issueq config validate --json
pnpm issueq config show --json
```

`show` 返回 `configured`（文件内容补齐默认值）、`effective`（当前 daemon 实际使用的配置）、`restartRequired` 和 `hotReloadFields`。离线时两份配置相同，代表下次启动的设置。

| 字段 | 生效时机 |
| --- | --- |
| `concurrency`、`maxWorktrees`、`scheduler.speculativeBudget` | 下次准入 / Scheduler Tick |
| Adapter、调度策略、Tick 间隔、租约、心跳、重试次数、retention、workflow、integration | 重启 daemon |

配额必须为有限非负整数，0 表示暂停新增占用；降低配额不取消已运行的 Worker。心跳间隔必须小于租约时间。CLI Adapter 名称不能重复或占用 `mock` / `shell`；`defaultAdapter` 必须已定义。

修改配置后先运行 `config validate`。运行中的非法配置不会被默认值替代；相关操作返回明确错误，修复文件后重试。需要重启的改动通过 `daemon stop` 后的下一次异步命令自动拉起 daemon 生效。

同一文件版本复用已验证的解析结果；每次读取检查 mtime、size、inode 与 ctime，覆盖普通编辑及原子替换。返回配置与缓存 / 启动配置相互独立，调用者修改返回值不影响后续操作；缓存不改变上述热更新 / 重启规则。

## 有界推测策略

`scheduler.speculationPolicy.mode` 默认 `static`；显式选择 `measured` 后，用近期已评估 Prep 的跟踪耗时和保守失效估计限制新增推测，静态 `speculativeBudget` 仍为硬上限。数据不足回退静态规则，必需 Prep 不受此策略限制，降低预算不取消现有 Worker。策略需重启生效，完整字段、测量边界与任务规格变更取消规则见 `docs/SPECULATION.md`。它不是 Token / 美元预算，也不保证真实 LLM 收益。

## 自动 QA / Repair（显式启用）

`workflow.autoQa` 和 `workflow.autoRepair` 默认均为 `false`，兼容 0.4 的手动流程。启用后，运行中的 Scheduler 分别派发 `QA_PENDING` 的 QA 和 `QA_FAILED` 的 Repair。可分别指定 `qaAdapter` / `repairAdapter`，省略时使用默认 Adapter；对应 Adapter 必须具备角色能力。Shell 必须显式配置对应的 `qaInstructions` / `repairInstructions`，其他 Adapter 可使用默认指令。

```json
{
  "workflow": {
    "autoQa": true,
    "autoRepair": true,
    "maxRepairAttempts": 2,
    "maxQaInfraRetries": 2,
    "retryBackoffMs": 1000,
    "maxBackoffMs": 60000
  }
}
```

Repair 轮数在原子认领 Run 时递增，成功创建提交也不重置；达到上限且 QA 仍失败则阻塞。QA 基础设施重试独立计数：上例允许首次 QA 加两次重试；`INCONCLUSIVE`、缺失 / 非法自动 QA 报告消耗此预算，用户取消或优雅停止不消耗。新的任务提交或有效 QA 结论重置 QA 基础设施计数，不重置 Repair 轮数。重试采用有上限的指数退避，与执行 `maxRetries` 分离。以上设置均需重启 daemon 生效。

```bash
pnpm issueq task automation <taskId> pause --json
pnpm issueq task automation <taskId> resume --json
pnpm issueq task automation <taskId> reset --json
pnpm issueq status --json
```

`pause` 只暂停新调度，不中断当前 Worker；`run cancel` 会同时暂停该任务的自动化。`resume` 保留预算与退避，耗尽预算时须显式 `reset`。`reset` 要求无活跃 Worker，清空重试与阻塞并恢复自动化，但不解除其他原因的 `BLOCKED`。终态 Task 不支持重启。状态的 `automation` 列表给出暂停、计数、下一次尝试和预算阻塞；容量原因见 `scoreboard.backpressureReasons` 与 `storage`。容量不足只等待，不消耗循环预算。

Repair 的 `ISSUEQ_REPAIR_INPUT_PATH` 包含持久化完整缺陷及验收标准；详见 `skills/issueq-repair/SKILL.md`。自动 QA/Repair 不自动发起集成或代替审批；显式交付流程见 `docs/INTEGRATION.md`。

## 集成默认设置

`integration.targetRef` 默认 `refs/heads/issueq/integration`，`timeoutMs` 默认 600000。`ciCommand` 可省略，但每次请求必须从配置或请求得到非空 argv；没有默认 no-op CI。设置在 daemon 启动时冻结，并在请求时复制到持久化记录。并发与容量使用已有的 `concurrency.integrator` / `maxWorktrees`。

```json
{
  "integration": {
    "targetRef": "refs/heads/issueq/integration",
    "ciCommand": ["pnpm", "test:ci"],
    "timeoutMs": 600000
  }
}
```

## 执行结果版本与显式重做

Coding 记录 action 依赖闭包中的提交和完整依赖边；Repair 继承被修复结果的执行输入。上游提交、依赖边或运行中的自身 head 改变时，未集成下游结果保守失效，Task 转 `BLOCKED`，旧 QA / Completion 记为 STALE，晚到 Worker 结果只归档而不推进 Task。Supervisor 停止失效执行，重启后重新核对版本。

`task get` / `status.automation[].result` 显示 `valid`、`reason` 和结果所属 `runId`，`run status` 提供 `inputVersions` / `inputValid`，Completion 提供 `resultValid`。失效结果禁止 QA、Repair 和交付状态迁移，automation reset 不能绕过此阻塞。

```bash
pnpm issueq task redo <taskId> --json
```

`redo` 要求任务未终结且无活跃 Worker；清空当前 head、旧 Preparation / Read Set 和重试预算，从 `READY` 使用当前依赖重新执行。旧提交、Run 与 Completion 保留为历史，Task 的暂停选择保留；暂停任务还需显式 resume。升级前缺少可信输入版本的依赖任务产出会保守阻塞，可按相同路径重做。仓库目标 Ref 的后续移动由集成候选重新验证，不被当作隔离 Task 的新产出。
