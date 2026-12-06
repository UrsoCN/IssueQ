# 共用 RPC 与 Daemon 发现

`@issueq/protocol` 的 `RPC_METHODS` 是 RPC 输入、输出和只读分类的唯一注册表。Supervisor 的强类型 handler 表必须覆盖全部方法；Server 和 Client 均校验契约。输入错误为 `INVALID_INPUT`，handler / peer 返回不合法输出为 `INTERNAL_ERROR`。无参数方法只接受省略参数或空对象；`scheduler.tick` 始终强制运行一次并返回完成后的状态，不接受额外 `force` 字段。

```ts
import { DaemonClient } from "@issueq/runtime";

const client = DaemonClient.forRepo(repoRoot);
const runs = await client.call("run.list", { taskId: "T", status: "COMPLETED" });
const preparation = await client.call("task.preparation.get", { taskId: "T" });
const prerequisites = await client.call("integration.prerequisites", { integrationId });
```

`call` 根据方法推导输入及结果类型，不再接受调用者指定的 `<TResult>`。`run.list` 支持 taskId / role / status 过滤，最新记录优先，limit 默认 50、范围 1–500。已有 Task 无 Prep 时返回 null，未知 Task 返回 NOT_FOUND。三个查询均不推进事件或持久化游标，在维护写屏障期间仍可用。

`callRaw(method, params?, timeoutMs?)` 是显式的未知结果传输入口，仅用于实验 peer、非法输入测试和 wire 诊断；仍验证 JSON-RPC 帧、响应 ID 与错误，但不验证领域输入 / 结果。业务适配器应使用 `call` 和注册表，而非自行声明返回类型。`event.read` 因可推进命名游标，仍分类为写操作；不能因名称包含 read 就绕过写屏障。

## 发现、启动与所有权

Runtime 导出 `detectWorkspaceRoot`、`getRunningDaemonClient` 和 `ensureDaemonRunning`。前者检测 Git 根目录（非 Git 时返回传入目录）；发现会使用已有 PID 元数据中的 Socket 路径，包括长路径回退。只有 `DAEMON_UNAVAILABLE` 被当作未运行；可连接但契约不兼容的 peer 直接报错，不触发第二次启动。

```ts
const client = await ensureDaemonRunning(repoRoot, {
  launch: async (root, signal) => {
    // 调用方提供 CLI / 插件自己的启动入口；runtime 不依赖 CLI。
    signal.throwIfAborted();
    await launchOwnDaemon(root, signal);
  },
  timeoutMs: 8000,
});
```

工作区必须已初始化。同一进程按真实根路径共享启动 Promise（含 symlink 别名），首位调用者决定 launcher 与整体期限；跨进程仍由已有 Supervisor singleton lock 仲裁。timeoutMs / pollIntervalMs / probeTimeoutMs 是 1–2147483647 的整数，默认 8000 / 80 / 1500。整体期限包含探测、launcher 与 readiness，launcher 返回不代表成功，必须实际读到有效 `daemon.status`。

失败 / 超时后移除共享尝试，允许重试。超时会 abort 启动信号，launcher 应协作停止后续启动步骤；不能强行取消任意 Promise，也不会杀死已启动或晚到的 daemon。后续尝试先探测现有 daemon；不配合 signal 的 launcher 仍可能晚到，singleton lock 保证只有一个 owner。Client 退出 / RPC 超时不撤销已认领的 Worker。

后续 MCP / Hooks / 插件仅做薄封装。Catalog 的 readonly 是内部写屏障分类，不是用户授权策略；自动注册 Tool 仍须显式限制写操作，不能把查询能力或审批审计标签当作额外执行授权。
