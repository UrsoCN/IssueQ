# 安全集成与交付

Integration 是独立持久化领域，不用 Task `DONE` 推断某个目标已交付。请求先返回 `QUEUED`；Supervisor 按同目标依赖与 integrator / Worktree 配额构建候选，在 detached Worktree 执行确定性 CI。请求显式发起，推进不依赖 task scheduler 是否启用；默认必须人工审批。

```bash
pnpm issueq integration request A --target refs/heads/issueq/integration \
  --ci-command '["pnpm","test:ci"]' --idempotency-key request-A-1 --json
pnpm issueq integration status <integrationId> --json
pnpm issueq integration list --task A --status WAITING_APPROVAL --json
pnpm issueq integration approve <integrationId> --candidate <candidateCommit> \
  --validation <validationId> --approver <reviewer> --json
```

CI argv 必须来自请求或 `integration.ciCommand` 配置；不通过 Shell 或 LLM 渲染。执行可能调用网络或仓库脚本，按真实命令授权。退出 0 且 candidate HEAD / tracked 内容未被 CI 修改才可通过；超时或候选内容改变记 INCONCLUSIVE。日志在 `.issueq/logs/`，完整结果及错误由 `integration status` 查询。

```mermaid
flowchart LR
    queued[QUEUED] --> building[BUILDING]
    building --> validating[VALIDATING]
    validating --> waiting[WAITING_APPROVAL]
    waiting --> approved[APPROVED]
    approved --> delivering[DELIVERING]
    delivering --> delivered[DELIVERED]
    building --> failed[FAILED / STALE]
    validating --> failed
    waiting --> failed
    approved --> failed
```

## 版本与审批边界

请求绑定当前 Task source、结果 Run、当前 task-QA、验收规格哈希、action 输入版本与 action/integration 依赖图。未知依赖来源、无提交或无当前成功 QA 均拒绝。审批绑定完整 source / target 基线 / candidate / 成功 CI 结果；`approver` 只是审计标签，不是身份认证。审批立即返回，随后异步交付；只有 `DELIVERED` 表示交付投影完成。

同目标 action 和 integration 上游必须已交付匹配的 source 版本，且目标仍包含该上游交付提交；给另一个目标交付过或手工将 Task 设为 DONE 不能解锁。无依赖任务可独立退休。Task DONE 后，未变更的 source / QA 可再请求交付到其他目标。

同幂等键同参数返回原请求，哪怕当前规格或配置已改变；失败或版本变化后用新键/新请求重新构建并验证，不复用旧审批。冲突 / CI 失败只保存报告并升级人工处理；不自动修改用户主工作区或无限 Repair。`task redo` 仅用于已失效且未集成的结果，需先停止活跃 Worker。当前有效源需修复时，由调用方明确授权 `INTEGRATING → QA_FAILED → Repair → Re-QA`，或另建任务；仅验收规格改变时，未终结任务可走 `BLOCKED → QA_PENDING` 后重新 QA。已 DONE 的新需求另建任务。

## 本地工作区保护与恢复

首版交付只支持**未被任何 Worktree checkout 的完整本地分支 Ref**，默认 `refs/heads/issueq/integration`。主工作区必须 clean（仅排除引擎 `.issueq/` 本地状态）；符号 Ref 和已 checkout 的目标即使 clean 也拒绝，避免只移动 Ref 而使索引 / 文件失配。引擎不 checkout、reset 或直接修改主工作区，也不 push。不要在交付期间并发 checkout 或修改目标 Ref；外部 Git 写入不受 daemon 的内部互斥控制。

交付先持久化 intent，再在一次 Git ref 事务中执行目标旧值 CAS 与 `refs/issueq/deliveries/<integrationId>` receipt 创建，最后原子发布 repository Snapshot、交付事件及 Task DONE。Supervisor 交付互斥覆盖现有 RPC / 启动 / 终结，并延后新 Worker 结果投影。receipt 存在时可幂等补数据库；仅目标恰好等于 candidate 不足以归属为引擎交付。记录历史已发生交付不会覆盖后来变更的 Task。

重启自动恢复未完成 intent 和 durable CI exit；重复恢复不创建重复 Snapshot 或交付。引擎内部 candidate / receipt Ref 被保留，勿手工清除。repository Snapshot 的发布不隐式切换后续 Coding 的根基线：当前执行输入仍以仓库 HEAD 加 action 依赖构建。

## 升级

停止旧 daemon 后重启，追加 migrations 013–014。旧 QA 无法证明当时的验收规格，Integration 不回填假定哈希；重新 QA 后再请求交付。离线 `status` / `integration list` 可读持久化队列；旧 schema 尚无 Integration 表时列表为空。
