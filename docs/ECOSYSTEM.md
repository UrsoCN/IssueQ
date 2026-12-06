# 生态接入

Hooks、MCP 和 DeepSeek Harness 插件是三个可独立使用的薄入口。它们复用 `RPC_METHODS`、Runtime 的工作区发现和 `DaemonClient`，只负责 Schema 转换、工具注册和事件提示。状态、准入、隔离、审批及恢复仍由同一个 Supervisor 执行。

## 启动工作区

在 IssueQ 源码仓库安装并构建，再对目标仓库初始化、启动 daemon：

```bash
pnpm install
pnpm build
pnpm issueq init --cwd /absolute/target-repo
pnpm issueq daemon start --cwd /absolute/target-repo
```

三个入口连接已有 daemon；接入前完成初始化和启动。`--cwd` / 插件 `cwd` 可以指向 Git 子目录，Runtime 负责找到仓库根目录。前端关闭或插件卸载只释放自己的连接 / 注册，已认领的 Worker 继续运行。

## MCP stdio

使用标准 MCP SDK 的 stdio 入口：

```bash
pnpm issueq:mcp --cwd /absolute/target-repo
```

宿主的 `mcpServers` 配置示例（替换绝对路径）：

```json
{
  "mcpServers": {
    "issueq": {
      "command": "node",
      "args": ["/absolute/IssueQ/packages/mcp/dist/bin.js", "--cwd", "/absolute/target-repo"]
    }
  }
}
```

工具名由 RPC 名机械映射：`task.get` → `issueq_task_get`，`task.dep.check` → `issueq_task_dep_check`。`tools/list` 给出 Protocol 生成的完整输入 JSON Schema；调用通过 typed Client 验证入参和返回值。成功结果为 JSON 文本；领域错误通过 `isError: true` 返回，保留 `code`、`message` 和 `details`。stdout 只输出 MCP 帧，诊断输出到 stderr。

默认注册 catalog 中的只读方法。通过可重复的 `--write-method` 明确开放需要的写工具：

```bash
pnpm issueq:mcp --cwd /absolute/target-repo \
  --write-method task.create --write-method run.spawn --write-method qa.submit
```

没有开放的写方法不能通过工具名绕过。`event.read` 会推进持久化游标，属于写工具；观察事件使用默认可用的 `issueq_event_wait`。`integration.approve` 也必须单独开放，且每次实际审批仍要求用户明确授权、匹配候选提交与 validation。配置开放工具不替代会话内的用户授权。

需要主动事件提示时增加 `--events-since <seq>`。Server 在 MCP 初始化后循环只读 `event.wait`，以标准 `notifications/message` 推送 `{ events, lastSeq, cursor, timedOut }`，logger 为 `issueq.events`、level 为 `info`。客户端可通过 `logging/setLevel` 控制显示；部分宿主仅展示日志，可直接使用 `issueq_event_wait` 获取结构化事件。

通知是提示，消费方保存自己处理成功的 `lastSeq`，重连时传回该值。日志过滤、断线或宿主处理失败都可能需要重新读取；Server 不推进数据库命名游标。关闭后停止轮询，当前只读等待最长约 1 秒结束；daemon 不可用时停止通知循环并报告错误，宿主重连即可从保留的 seq 重放。未传 `--events-since` 时不创建后台轮询。

## DeepSeek Harness 插件

`packages/dsh-plugin` 对接 **dsh `0.2.2-rc.5` / Cordis `4.1`** 的实际 `ctx.tools.register` 接口；宿主包作为 peer 提供，生产代码只导入它们的类型。版本范围在包内显式声明，升级宿主前重新验证其工具接口。IssueQ 要求 Node >=22，dsh 的 Node 要求以对应宿主版本为准。

在目标 profile 的 `cordis.patch.yml` 添加一条插件插入（可直接使用已构建 checkout 的绝对路径）：

```yaml
- insert:
    - id: issueq
      name: /absolute/IssueQ/packages/dsh-plugin/dist/index.js
      config:
        cwd: /absolute/target-repo
        writeMethods:
          - task.create
          - run.spawn
          - qa.submit
```

省略 `writeMethods` 只注册查询工具；工具名、输入 Schema 与 MCP 相同，结果由宿主渲染为 JSON。插件只依赖 `tools` 服务，按首次调用惰性发现工作区；宿主的工具策略照常执行。调用开始前检查宿主取消信号；RPC 已发出后以基座的有界响应结束，不因宿主取消而撤销已认领任务。Cordis 卸载插件时自动注销工具。

使用 `issueq_event_wait` 读取事件，无额外插件事件总线或调度线程。

## Harness Hooks

通用模板见 [examples/hooks/README.md](../examples/hooks/README.md)，脚本在宿主空闲或工具调用后执行一次即时只读查询，输出：

```json
{"lastSeq": 42, "additionalContext": "QA_FAILED: task T. Review the QA report before deciding the next action."}
```

宿主将 `additionalContext` 注入 Coding Agent 上下文，注入成功后保存 `lastSeq`，下一次通过 `--since` 传入。脚本提示 `QA_FAILED` 和当前仍处于 `WAITING_APPROVAL` 的 Integration；它不触发 Repair 或 Approval。失败时不输出成功游标，宿主保留原 seq 重试。每次最多消费 50 个匹配事件，后续调用继续分页。

## 验证范围

回归覆盖默认查询 / 显式写工具、Schema 的必填 / 默认 / 边界、领域错误、真实 MCP SDK 内存与 stdio 客户端、事件通知不推进游标、MCP 客户端退出后 Worker 完成、实际 Cordis / ToolsService 的注册与卸载，以及 Hooks 的重放。接入仅增加传输转换，没有数据库迁移或新业务状态机。
