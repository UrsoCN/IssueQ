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

MCP / Hooks / 插件使用同一薄封装（见 `docs/ECOSYSTEM.md`）。Protocol 的 `rpcInputJsonSchema` 负责 JSON Schema 转换，Runtime 的 `createRpcTools(writeMethods)` 默认只暴露查询并按显式列表开放写工具；`callRpcTool` 只转发已注册名称到 typed Client。Catalog 的 readonly 是内部写屏障分类，不是用户授权策略；开放 Tool 不替代实际调用的用户授权。

## 只读事件等待与 Run 等待

```ts
const page = await client.call("event.wait", {
  since: lastSeq,
  types: ["QA_FAILED", "INTEGRATION_CONFLICT"],
  timeoutMs: 30_000,
});
lastSeq = page.lastSeq;
```

`event.wait` 可按 types / entityType / entityId 过滤，limit 默认 50、上限 500；timeoutMs 默认 30000，范围 0–30000，0 为即时查询。它返回 `{ events, lastSeq, cursor, timedOut }`，有匹配事件时立即返回，无匹配事件才等待 / 超时。显式 since 优先于 cursor；否则在请求开始时只读采样命名游标（缺失视为 0），不会创建 / 推进持久化游标，等待期间其他调用推进同名游标也不会改变本次起点。消费方在下一次调用使用 lastSeq，处理失败时保留原 since 以重放；查询本身不承诺消费恰好一次。

每页固定读取到已采样的高水位。达到 limit 时 lastSeq 停在最后返回事件，避免跳过后续匹配；不足 limit 时可推进至已扫描的高水位，包括被过滤掉的事件。未来 since 不向后退，cursor 字段只是传回名称。超时不是错误，返回空 events 和 timedOut=true。

Supervisor 在首读前注册观察者，以事务结束后的合并通知唤醒；通知只作提示，始终重读 SQLite，所以回滚不能发布事件。其他连接 / 进程的写入由 100ms 轮询兜底；事件序号不变时不反复逐观察者扫描。最多 256 个并发等待，超额返回 RESOURCE_LIMIT；断连 / 停机取消等待、移除监听并清理计时器。长轮询不进入 RPC 写链，不阻塞维护 / delivery 的排空，写屏障期间也可用。

Typed Client 默认给 `event.wait` 的传输期限留出服务器等待时间 + 1500ms；显式传输 timeout 仍优先。断连和传输超时返回 DAEMON_UNAVAILABLE，不隐式确认 / 丢弃事件。

Runtime 的 `waitForRun(repoRoot, { runId, timeoutMs?, pollIntervalMs? })` 为 CLI `run wait` 和后续适配器共用。在线仅初次探测 daemon，然后等待该 Run 的终结事件，状态从本地只读数据库读取；不再每轮双 RPC。daemon 不可用时继续离线轮询 / 重试发现，不自动启动；终态 Run 离线立即返回。`--interval` 保持 20–10000ms 范围，现在控制离线轮询 / 重连，不延迟在线完成事件。等待超时返回 TIMEOUT，只结束等待，不取消 Worker。
