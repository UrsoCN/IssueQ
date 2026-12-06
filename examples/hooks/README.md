# Coding Agent 事件提示模板

先在 IssueQ checkout 运行 `pnpm build`，初始化目标仓库并启动 daemon。然后在宿主的 idle / after-tool 回调中执行：

```bash
node /absolute/IssueQ/examples/hooks/issueq-events.mjs \
  --cwd /absolute/target-repo --since 0
```

stdout 是通用 JSON `{ lastSeq, additionalContext }`。宿主需要将 `additionalContext` 映射到自己的上下文注入接口；它不是自动安装的宿主配置。以每个会话为单位管理 seq，只有注入成功才保存返回的 `lastSeq`。首次使用 `0` 回放已有事件；需要从某个已处理位置继续时传入对应 seq。

- `QA_FAILED`：提示检查 QA 报告。
- `INTEGRATION_VALIDATED`：查询当前 Integration，只提示仍为 `WAITING_APPROVAL` 的候选。
- 无匹配提示：`additionalContext` 为空字符串，仍可保存成功返回的 `lastSeq`。
- 查询失败：退出码非零，诊断写到 stderr；保留原 seq，下次重试。

单次 `event.wait` 的等待时间为 0，最多 50 条匹配事件，不创建或推进命名游标。宿主串行调用同一会话的 Hook，避免多个回调竞争同一 seq；不同会话可独立观察。提示只用于上下文，Repair、审批和其他写操作继续按用户授权调用已有 CLI / 工具。

这个模板直接引用 checkout 的 Runtime 构建产物。复制到独立宿主项目时，将 import 改为已安装的 `@issueq/runtime`；其余消费流程保持一致。完整 MCP / dsh 接入见 [生态接入](../../docs/ECOSYSTEM.md)。
