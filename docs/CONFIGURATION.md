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
| Adapter、调度策略、Tick 间隔、租约、心跳、重试次数、retention | 重启 daemon |

配额必须为有限非负整数，0 表示暂停新增占用；降低配额不取消已运行的 Worker。心跳间隔必须小于租约时间。CLI Adapter 名称不能重复或占用 `mock` / `shell`；`defaultAdapter` 必须已定义。

修改配置后先运行 `config validate`。运行中的非法配置不会被默认值替代；相关操作返回明确错误，修复文件后重试。需要重启的改动通过 `daemon stop` 后的下一次异步命令自动拉起 daemon 生效。
