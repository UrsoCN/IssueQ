# Artifact DAG 与局部重准备

Preparation 可继续输出旧全量清单，也可为每个产物声明 `logicalKey`、inline `read_set` 和 `dependsOn`。同 Task 的逻辑键稳定，Artifact ID / version / 内容哈希 / 输入边不可变；`artifact_heads` 指向当前版本，历史版本不会被新报告覆盖。文件使用 Git blob 哈希，目录使用排序后的路径 / blob 集合 SHA-256（包含增删），契约使用 Snapshot `contractHashes` 或契约文件哈希。

```json
{
  "snapshotId": "<pinned Snapshot>",
  "artifacts": [
    { "logicalKey": "left", "kind": "analysis", "contentPath": "left.md", "read_set": [{ "resourceUri": "src/left", "resourceKind": "directory", "readPolicy": "selective" }], "dependsOn": [] },
    { "logicalKey": "right", "kind": "analysis", "contentPath": "right.md", "read_set": [{ "resourceUri": "src/right", "readPolicy": "selective" }], "dependsOn": [] },
    { "logicalKey": "plan", "kind": "plan", "contentPath": "plan.md", "read_set": [], "dependsOn": ["left"] }
  ],
  "read_set": [],
  "assumptions": ["Verify external API compatibility before Action"]
}
```

`dependsOn` 接受同报告逻辑键、patch 中保留的本地键或当前 VALID 外部 Artifact 的精确 ID。缺失 / 过期输入、重复键及跨版本逻辑环整体回滚。全局 Read Sets / boundaries 保守应用于每个产物；inline 数组明确归属，不使用猜测的随机 Artifact ID。两个输入数组显式为空表示声明无输入；遗漏任一数组时，资源变化保守失效。原有模块契约边界检查仍生效，只有文件支持 deferred 刷新。

`task validate` 返回 `invalidatedArtifactKeys` / `reusedArtifactKeys`。例如 left 变化只失效 left 和 plan；right 保留原 ID、版本及 source Snapshot，并另记成功验证的目标 Snapshot。外部版本替换或验证失效会传播到当前消费者，撤销其旧认知及未集成的 Action / QA 结果；已 DONE 历史交付不回滚。

## Worker 交付与竞争保护

报告中的 `contentPath` 可以相对 Prep Worktree 或为绝对路径；归档前解析真实路径，源文件必须落在该 Worktree 或受管理的 `artifactsDir` 内。目录遍历及指向外部的文件 / 目录符号链接被拒绝，内部链接可用；这只是归档输入边界，不是 Worker 的操作系统沙箱。根目录 Read Set（`resourceKind: "directory", resourceUri: "."`）覆盖全库的目录成员与保守契约检查。

进入 REPREPARING 后，Supervisor 基于实际输入重新计算子图，通过 `ISSUEQ_REPREPARE_INPUT_PATH` 提供目标 Snapshot、invalidKeys、完整 expectedHeads、执行输入版本及 SHA-256-verified retainedArtifacts 副本。Worker 只产出 invalidKeys 的新版本，以 `mode: "patch"` 和原 expectedHeads 写报告。只接受完整失效子图，不接受任意局部覆盖。

启动 / 激活时重新检查上下文及保留字节；报告时核对仓库 HEAD 和输入版本，原子投影时再次验证 heads / 子图。过时报告失败关闭、保留原版本、终结 Run 并释放 pin；重复恢复不重复生成版本。老 Harness 可以全量重准备，但不会得到局部复用收益。

Action 只组装当前 VALID 且已验证目标 Snapshot 的 heads，清单包含 logicalKey / version 和独立的 SHA-256-verified 内容副本；全局 / inline deferred 文件均从 Action Snapshot 刷新。源 Snapshot、验证目标、失效上下文和 Read Set 引用受现有 retention GC 保护，GC 与 Worker 启动 / 结果投影共享互斥；不手工删除这些 refs 或归档文件。

## 升级与查询

停止旧 daemon 后重启，自动追加 migration 015。旧清单保持全量验证语义，旧执行输入在无 Artifact DAG 时保持原哈希，不因升级被无谓判旧。`artifact list --task <id> --json` 可读 logicalKey / version / status / validatedSnapshotId；验证结果和事件提供机器可读的复用 / 失效键。Preparation 与 Coding 操作边界见对应 `skills/` 指南。
