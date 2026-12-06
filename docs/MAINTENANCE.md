# 诊断、容量与保留

`issueq status --json` 返回最近 20 条持久化 `diagnostics`（taskId、runId、stage、code、message），最多 50 项 `dependencyBlockers`，以及 `storage` 中的磁盘工作区数、保留数、工作区 / 产物字节数。诊断使用 EventStore，重启后仍可查看；同一连续错误在一分钟内合并显示。

Scoreboard 的 `worktrees.active` 表示活跃预留，`retained` 表示没有活跃 Run 的磁盘目录。`maxWorktrees` 限制两者之和；降低配额不会终止已有 Run。完成的 Coding / Repair 工作区仍保留，容量耗尽时需执行 GC 或增加配额。目录大小以文件逻辑字节数计算，不跟随符号链接，不等于文件系统实际分配块数。

状态查询的目录字节数共享在途扫描，并在扫描完成后缓存 1 秒；失败不缓存，GC apply 会清除缓存。工作区数量与保留数量每次查询重新读取，准入和 GC 不使用缓存的字节统计作为容量或删除依据。

自动 QA / Repair 同样受角色槽位与实际 Worktree 配额约束，不绕过保留策略。通过 `status.automation` 区分任务暂停、预算耗尽和重试退避，通过 `scoreboard.backpressureReasons` 查看容量阻塞。用户取消会持久化 Task 暂停；daemon 优雅停止不会暂停 Task，重启后可以继续调度。被新提交 / attempt 替代的自动 QA 会被取消，旧结果只能保留为 STALE，不消费新版本的重试预算。

```bash
pnpm issueq gc --json          # 展示 candidates / protected，不删除资源
pnpm issueq gc --apply --json  # 按当前状态重新生成计划并清理
```

GC 由持有单例锁的 daemon 执行。CLI 必要时启动 daemon，因此即使 dry-run 也可能触发常规启动恢复；GC 自身只在 `--apply` 时删除资源。应用 / delivery 的写屏障先暂停新准入与 RPC 写入，排空在途 Scheduler tick、Integration build、watchdog 和启动 / 终结链；之后才冻结新的 Worker 投影与心跳写入。只读查询（包括依赖检查 / Completion）仍可用。解除时先为健康 Worker 续租，再唤醒调度与集成；不会等待发起屏障的交付队列自身。

启动恢复不等同于 GC：它只补完未应用的结果、释放实际终态 live pins，并按磁盘目录 / Git 注册定向清理已知临时 Worktree；不重复遍历已处理的历史 Run。成功 Coding / Repair、未知目录与仍有活跃 owner 的复用目录保留。已知 Task Ref 与当前 head 不符时修复，已知空 head 的旧 Ref 用旧值比较删除，未知 Task Ref 不动。

配置 `retention.worktreeMs`（默认 24 小时）、`retention.refMs`（默认 7 天）分别指定终态工作区和内部 Ref 的最低保留期；0 表示立即符合年龄条件。配置重启后生效，GC 需显式调用。

工作区完成后新增的未捕获提交也会阻止回收（`unrecorded_commit`）。Artifact 引用为符号链接时，同时保护链接本身和实际目标的路径。

候选 Worktree 的 Git status / HEAD 检查失败时，保护该目录（`git_status_unavailable`），在 `errors` 返回原因并继续其他候选；预览不隐式写诊断，apply 才尝试持久化错误。损坏目录不会被当作 clean 目录删除。

只清理已知终态 Run 拥有的 `.issueq/worktrees/` 子目录，以及已知的 `refs/issueq/runs/`、`refs/issueq/inputs/`。活跃 Run、未释放 pin、当前 Task / Completion 提交、Preparation / Read Set / 非 DISCARDED Artifact 引用，以及工作区中的未提交修改均受保护。未知目录、符号链接和 Task refs 不清理。Ref 删除使用旧值比较，避免删除已经更新的引用。Git 拒绝移除已注册工作区时保留它并记录诊断。

GC 保留 Snapshot、Run、事件和 Artifact 元数据，也不删除归档产物文件或日志。删除的工作区目录不可直接撤销；已捕获的任务提交由保留的 Task / Completion Ref 保护。删除的过期内部 Ref 在后续 Git 对象回收后可能无法恢复。返回的 `removed` 与 `errors` 给出实际结果，重复执行是幂等的。
