# IssueQ 架构设计文档（DESIGN）

> 项目定位：面向 Coding Agent 的本地优先、跨 Harness、异步乱序多 Agent 执行与认知调度引擎。
> 构想来源：`docs/面向Coding_Agent的异步乱序多Agent执行引擎.md`

---

## 1. 设计目标与核心原则

IssueQ 解决单 Agent 串行开发和传统严格依赖 Workflow 的吞吐瓶颈：借鉴现代 CPU 的 **Out-of-Order Execution**、**RCU-inspired Snapshot** 与 **Speculative Execution**，不仅调度“任务”，更调度 Agent 的“认知工作”（Read / Analyze / Plan / Draft），并在依赖满足后通过增量验证复用有效认知、按依赖顺序安全集成代码。

### 1.1 四条架构原则

1. **Agent 负责智能决策，程序负责确定性控制**
   需求理解、任务拆解、代码编写、语义分析交给 LLM / Skills；状态机迁移、依赖检查、并发控制、Worktree 隔离、事件持久化、集成门禁全部由确定性程序执行。
2. **Core + Daemon 与交互层彻底解耦**
   核心引擎与后台常驻 Supervisor 独立于任何特定前端。**第一阶段形态为 `CLI (--json) + Skills`**；生态入口 `MCP Server`、`dsh-plugin` 与 Hooks 仅做薄适配，不重写业务逻辑。
3. **Schema 驱动多端契约**
   所有动作的入参、出参、事件载荷和 Artifact 格式由统一的 Zod / JSON Schema（`packages/protocol`）定义，同时服务于 CLI 参数校验、IPC 通信、Skills 输出规范，以及 MCP 的 `inputSchema` 与插件接口。
4. **本地优先、事件溯源、崩溃可恢复**
   使用 **Append-only Event Log + SQLite 投影表** 记录全量状态，结合任务租约（Lease）和心跳机制，确保任何客户端退出或进程崩溃后均可无损恢复。

---

## 2. 整体分层架构

```mermaid
flowchart TD
    subgraph ENTRY["交互与宿主层（薄适配层，平级扩展）"]
        direction LR
        CLI["CLI (@issueq/cli)<br/>首发：人类可读 + --json"]
        SKILLS["Skills (skills/)<br/>工作方法与契约规范"]
        HOOKS["Harness Hooks<br/>空闲/事件注入"]
        MCP["MCP Server (@issueq/mcp)<br/>stdio 薄封装"]
        DSH["dsh-plugin<br/>Cordis 工具薄封装"]
    end

    subgraph RUNTIME["运行时与隔离层 (@issueq/runtime + @issueq/git)"]
        CLIENT["DaemonClient (Unix Socket JSON-RPC 2.0)"]
        SUP["Background Supervisor Daemon"]
        AM["Worker Manager & Lease/Heartbeat"]
        ADAPT["Agent Adapters<br/>Claude / Codex / OpenCode / Shell / Mock"]
        GIT["Git Manager (@issueq/git)<br/>Worktree / Ref / Snapshot / Diff / Merge"]
    end

    subgraph CORE["核心引擎层 (@issueq/core)"]
        SVC["IssueQService (统一应用服务)"]
        SM["State Machines<br/>Task / AgentRun / QARun"]
        DAG["Graph Engine<br/>Task DAG + Artifact DAG"]
        SCHED["Issue Scheduler<br/>DepChecker / Scoreboard / Priority"]
        SPEC["Speculative Engine<br/>Snapshot / ReadSet / Invalidation"]
        INT["Completion Buffer &<br/>Integration Queue"]
        STORE["Event Store + SQLite Projection"]
    end

    subgraph PROTO["契约层 (@issueq/protocol，零 IO，被各层向下引用)"]
        SCHEMA["Zod Schemas / Enums / Error Codes / RPC Frame Types"]
    end

    CLI --> CLIENT
    MCP --> CLIENT
    DSH --> CLIENT
    CLI -.init / 纯只读快速路径.-> SVC
    SKILLS -.指导调用.-> CLI
    HOOKS -.消费游标.-> CLI

    CLIENT --> SUP
    SUP --> SVC
    SUP --> AM
    AM --> ADAPT
    SUP --> GIT
    ADAPT --> GIT

    SVC --> SM
    SVC --> DAG
    SVC --> SCHED
    SVC --> SPEC
    SVC --> INT
    SVC --> STORE

    CLIENT -.校验.-> SCHEMA
    SUP -.校验.-> SCHEMA
    SVC -.契约.-> SCHEMA
```

> **严格单向依赖**：`cli/mcp/dsh-plugin -> runtime -> core & git -> protocol`。`@issueq/core` 绝不反向依赖 `@issueq/runtime` 或感知 Socket/子进程；`@issueq/protocol` 保持纯类型与 Zod 契约、零 IO。

### 各层职责边界

| 层级 | 包名 | 职责 | 禁止事项 |
| --- | --- | --- | --- |
| 协议层 | `@issueq/protocol` | 所有命令/事件/Artifact/JSON-RPC 帧的 Zod Schema、TS 类型、统一错误码与退出码映射 | 不依赖任何 IO、SQLite、Socket 或子进程 |
| 核心层 | `@issueq/core` | 状态机、DAG、调度算法、失效判定、SQLite Event Store、Service 门面 | 不直接 spawn 子进程、不监听 Socket、不解析 CLI 参数 |
| Git 层 | `@issueq/git` | Git Worktree 创建/清理、Commit/Ref 锚定、Snapshot 捕获、Diff、Merge Candidate | 不直接操作任务状态机、禁止 shell 拼接 git 命令 |
| 运行时层 | `@issueq/runtime` | Background Supervisor Daemon、Unix Socket IPC Server & `DaemonClient`、Worker 生命周期、AgentAdapter、崩溃恢复 | 不混入交互渲染逻辑 |
| CLI 层 | `@issueq/cli` | 命令解析、自动拉起/连接 Daemon、TTY 与 `--json` 渲染（`init` 与无 Daemon 时的纯只读查询可直连 `IssueQService`） | **严禁**编写状态机流转、原始 SQL 或 Git 逻辑 |
| Skills 层 | `skills/` | 自然语言工作方法（规划、推测准备、开发、Review、修复、集成） | 不替代确定性状态校验 |

---

## 3. 进程模型与本地存储

### 3.1 Daemon + 薄客户端模型

任何 Coding Agent 会话（终端、IDE、MCP 客户端）都是短生命周期且可能随时中断的；而多 Agent 调度、长耗时 Worker、QA/Repair 闭环需要持续运行。因此将进程职责拆分为：

1. **Supervisor Daemon（常驻后台进程）**
   - 唯一持有调度循环（Scheduler Tick）、Worker 子进程句柄与租约续期。
   - 监听项目级 Unix Domain Socket（默认 `.issueq/supervisor.sock`，超长路径回退规则见 3.3），提供本地换行分隔 JSON-RPC 2.0 服务。
   - 通过独占锁文件（`.issueq/supervisor.lock`）+ `.issueq/supervisor.pid` 存活校验保证**单仓库单实例**，启动时严禁在未确认旧实例已退出前删除现有 socket。
   - **崩溃恢复策略（Review R6，不强行 reattach）**：启动时先根据 Run PID / bootstrap journal 清理孤儿进程；重放持久化 `run_finalizations`（含待 Git 捕获和待事务应用两阶段），也可从未中断的 Worker 退出证据恢复结果。没有可信完成证据的活跃 Run 以 `supervisor_crash_recovery` 失败并按重试策略恢复 Task，QA 为 INCONCLUSIVE / STALE；旧版终态 Run 也核对并修复缺失的 Completion / Snapshot / Task 效果，但绝不把主工作区后续提交归给无输出的旧 Run，亦不覆盖更新的 attempt。清理失败 / 临时 Worktree 与 owner pin，按当前 Task.headCommit 修复 Task Ref，并重新验证待就绪 Prep。
   - 收到 `SIGTERM` 或空闲超时（可配置）时优雅取消/等待活跃 Worker 并清理 PID/Socket 文件后退出。

2. **薄客户端（CLI / MCP / dsh-plugin）**
   - 通过 `@issueq/runtime` 提供的 `DaemonClient` 经由 Unix Socket 调用 `SupervisorDaemon`。
   - **读写路径约定**：
     - **写操作与异步触发操作**（`task.create/update/dep`、`run.spawn/cancel`、`qa.submit`、`integration.*` 等）统一以走 `DaemonClient -> SupervisorDaemon` 为目标架构，保证内存态调度器、并发记分板与状态变更一致；写操作与异步触发操作默认**立即返回**（如 `{ runId, taskId, status }`），绝不阻塞等待 Agent 完成。
     - **本地初始化与纯读路径**（`issueq init`，以及 Daemon 未运行时的 `task list/get`、`run status`、`event read --no-advance`）允许以 `{ readonly: true }`（WAL 模式）直接读取 SQLite，降低查询延迟。
     - **调度器兜底一致性**：从 Phase 1 起，Daemon 的 `SchedulerLoop` 既响应 RPC 写事件，也以持久化 SQLite `events.seq` 游标做低频周期扫描兜底，确保即便外部工具直连写了数据库也不会漏调度。
   - 支持 `autoStart`：CLI 调用 Daemon 命令时若 Daemon 未启动，自动以 detached 后台模式拉起（也可通过 `issueq daemon start/stop/status` 显式控制）。

### 3.1.1 持久化副作用意图与原子终结

- **Git checkout**：先将规范化的目标 Worktree 路径写入 CREATED Run，再调用 Git；即使 `worktree add` 后进程崩溃，恢复也知道补偿路径。
- **Shell / CLI Worker**：Supervisor 启动独立进程组的 bootstrap，写 `logs/<runId>.pid.json` 并等待 IPC activate；PID 和 Task / QA 状态落库完成后才执行实际命令，激活前后重查认领以拦截取消 / 停止竞争。IPC 断开或 Supervisor instance 失效时自行终止进程组。Journal 只记录归属、PID、退出码及中断标志，不记录 instructions / argv / credentials。自定义进程 Adapter 应实现同等启动屏障或自行保证持久可追踪的启动。
- **完成意图**：先持久化 capturePending 的 Worker 结果，再捕获提交并锚定 Run Ref；哈希、Prep 归档或 QA 报告准备好后形成完整决策。Core `applyRunFinalization` 在一个事务中更新 Run、Task、Completion、Snapshot、Prep / QA 及 pin，并记录 applied_at；失败整体回滚且保留意图，watchdog / startup 可重放，不得用错误覆盖已确定的结果。
- **Ref 与清理**：Run Ref 在事务前保护 Commit；Task Ref 在事务后从当前 Task head 同步并可在启动重试。已完成 Coding Worktree 按 retention 保留并计入磁盘配额；显式 GC 保护 pin、产物、当前提交和未提交修改（见 `docs/MAINTENANCE.md`）。数据库事务之外的临时工作区清理幂等重试并记录诊断。
- **验证范围**：真实 SIGKILL 窗口目前在 Linux / Node 测试；macOS 采用同一 Unix 进程组 / IPC 路径，但本次未实测。Windows 不承诺等同的进程组清理保证；这些恢复用例验证进程崩溃，不是断电持久性测试。

### 3.1.2 0.4 输入、调度与运维契约

- Action 输入清单以 `ISSUEQ_ACTION_INPUT_PATH` 交给 Worker，包含被 SHA-256 校验并复制的 Prep 产物、assumptions、从实际执行 Snapshot 刷新的 deferred 内容。产物丢失或内容不符会阻止激活。
- 仓库资源路径在 protocol 统一为 POSIX 相对路径，`.` 是根边界；旧 Read Set 别名读取时兼容。requiredArtifactType 必须匹配当前已验证 Preparation 或当前 Task head 结果快照中的 VALID Artifact。
- 队列候选查询与展示 limit 分离；每轮批量刷新依赖状态，fanout 用拓扑 bitset 去重，并由依赖事件 / SQLite data_version 失效缓存。基准与内存边界见 `benchmarks/README.md`。
- 配置 Schema 严格检查所有入口；daemon 冻结非配额设置，`config show` 同时返回文件与生效值。`RUNTIME_DIAGNOSTIC` 事件保留失败定位信息，status 展示阻塞原因和磁盘容量。GC、版本兼容与平台范围见运维、测试文档和 0.4 Release Notes。

### 3.2 拉/推事件衔接机制

CLI 天然是拉模式，为了同时兼容 CLI + Hooks 与 MCP Notifications / 插件工具，引擎统一暴露**基于单调递增序号 `seq` 的事件流**：

- **CLI / Hooks（拉模式）**：`issueq event read --cursor <name> --limit 50 --json` 支持持久化命名游标，默认推进读取位置，消费失败时须考虑重放；Harness 可将 `QA_FAILED` / `INTEGRATION_CONFLICT` 注入上下文。CLI `run wait` 已使用只读 `event.wait`，在线等待 Run 终结事件，离线读持久化状态，不自动启动 daemon。
- **共用等待底座（Review H6）**：Unix Socket RPC `event.wait({ since, cursor, types, entityType, entityId, limit, timeoutMs })` 以不超过 30 秒的长轮询返回事件 / 高水位；首读前注册，通知后重读已提交数据，100ms 兜底其他 SQLite Writer。过滤分页不跳过后续匹配，cursor 只采样、不推进；断连 / 停机取消，不进入 RPC 写屏障，最多 256 个等待。完整语义见 `docs/RPC.md`。
- **MCP / dsh-plugin（生态薄封装）**：MCP 可选循环调用同一 `event.wait` 转换为 logging notification；插件直接暴露事件等待工具。Hooks 在空闲 / 工具调用后即时查询并交给宿主注入上下文。未提供独立 `events.subscribe` RPC，消费端自管 seq / 重放和授权边界，见 `docs/ECOSYSTEM.md`。

### 3.3 仓库本地工作区布局

运行 `issueq init` 后在目标仓库根目录创建 `.issueq/`（加入 `.gitignore`）：

```text
.issueq/
├── config.json          # 并发配额、默认 Adapter、Budget、集成策略
├── issueq.db            # SQLite 数据库（WAL 模式）
├── supervisor.lock      # 单例互斥锁文件
├── supervisor.pid       # Daemon PID、启动时间与实际 socketPath 元信息
├── supervisor.sock      # 本地 Unix Domain Socket（默认路径）
├── worktrees/           # 隔离的 Git Worktree（按 taskId/runId 组织）
├── artifacts/           # Preparation 产物、Draft、QA 报告（按内容哈希或 ID 归档）
└── logs/                # Supervisor 日志与各 AgentRun 原始 stdout/stderr 日志
```

> **Unix Domain Socket 路径长度兜底**：Linux/macOS 对 `sun_path` 有 **104~108 字节**硬限制。若 `<repoRoot>/.issueq/supervisor.sock` 长度超过 96 字节，Daemon 自动回退至短路径 `<os.tmpdir()>/issueq-<sha256(repoRoot).slice(0,12)>.sock`，并将真实 `socketPath` 写入 `.issueq/supervisor.pid`，`DaemonClient` 按同一路径解析规则连接。

---

## 4. 核心领域模型与状态机

引擎将生命周期拆分为**三套正交状态机**，避免单一状态字段承载过多语义。

### 4.1 Task State Machine

```mermaid
stateDiagram-v2
    [*] --> BACKLOG
    BACKLOG --> READY: dependencies_ready / manual
    BACKLOG --> PREPARING: speculative_prep_scheduled
    READY --> PREPARING: prep_scheduled
    READY --> ACTION_READY: skip_prep (Phase 0/1)
    PREPARING --> PREPARED: prep_completed
    PREPARED --> WAITING_DEPENDENCY: action_deps_unmet
    PREPARED --> VALIDATING: action_deps_met
    WAITING_DEPENDENCY --> VALIDATING: action_deps_met
    VALIDATING --> ACTION_READY: valid
    VALIDATING --> REPREPARING: invalid
    REPREPARING --> PREPARED: reprepare_completed
    ACTION_READY --> EXECUTING: action_run_started
    EXECUTING --> QA_PENDING: commit_created
    QA_PENDING --> QA_PASSED: qa_pass
    QA_PENDING --> QA_FAILED: qa_fail
    QA_FAILED --> REPAIRING: repair_started
    REPAIRING --> QA_PENDING: repair_commit_created
    QA_PASSED --> INTEGRATING: integration_started
    INTEGRATING --> DONE: integrated_and_verified
    DONE --> [*]
```

补充终态/挂起态：`BLOCKED`、`CANCELLED`、`SPECULATIVE_DISCARDED`（任意非终态在满足权限与条件时可转入）。

> **渐进启用策略**：Phase 0/1 允许任务从 `READY` 直接进入 `ACTION_READY -> EXECUTING`，跳过 Preparation 阶段；Phase 2 开启两阶段模型后启用 `PREPARING -> PREPARED -> VALIDATING` 路径，状态机定义保持向前兼容。

### 4.2 AgentRun & QARun State Machine

- **AgentRun**：`CREATED -> STARTING -> RUNNING -> COMPLETED | FAILED | CANCELLED | TIMEOUT`
  每个 Run 绑定 `task_id`、`role`（`planner | prep | coding | qa | repair | integrator`）、`adapter`、`worktree_path`、`base_snapshot_id`、`lease_expires_at`、`last_heartbeat_at`、`token_usage`。
- **QARun**：`QUEUED -> RUNNING -> PASSED | FAILED | INCONCLUSIVE | STALE`
  绑定被测的 `commit_sha`（及可选的 `merge_candidate_sha`）；一旦对应分支更新，未完成的旧 QA 自动标记为 `STALE`。

### 4.3 三套状态机跨实体联动契约

`Task`、`AgentRun`、`QARun` 保持正交持久化，由 `SupervisorDaemon` 在 Run 生命周期节点按以下确定性规则联动，避免各实体状态脱节：

| 触发事件 | 涉及角色 | 联动行为与状态迁移 | 异常 / 边界分支 |
| --- | --- | --- | --- |
| Worker 启动成功 | `coding` | `AgentRun -> RUNNING`；若 Task 处于 `READY`（Phase 0/1 快捷路径）先转 `ACTION_READY`，再转 `EXECUTING`，记录 `assigned_worktree` | 启动失败则 `AgentRun -> FAILED`，Task 保持原态或回退 `ACTION_READY` |
| Coding Run 结束 | `coding` | 捕获 Worktree 新 Commit 并锚定 Git Ref；若产出新 Commit，`task.head_commit = outputCommit` 且 `Task: EXECUTING -> QA_PENDING` | 若 `exitCode == 0` 但**未产出新 Commit**，或 `FAILED`/`TIMEOUT`：未达重试上限回退 `ACTION_READY`（`retry_count++`），耗尽则转 `BLOCKED`（记录 `blocked_reason`） |
| QA 提交并启动 | `qa` | 在**独立临时 Worktree** 检出 `target_commit`（绝不直接在主工作区 `repoRoot` 执行）；`QARun: QUEUED -> RUNNING` | Worktree 创建失败则 `QARun -> INCONCLUSIVE`，不改变 Task 状态 |
| QA Run 结束 | `qa` | 优先解析结构化 QA 结论（`.issueq/artifacts/<runId>.qa.json` 中的 `PASSED \| FAILED \| INCONCLUSIVE`），无报告时退化为按退出码判定；`PASSED` → `Task: QA_PENDING -> QA_PASSED`，`FAILED` → `Task: QA_PENDING -> QA_FAILED` | Worker 崩溃/超时/取消导致无有效结论时，`QARun -> INCONCLUSIVE`，**不误判为代码缺陷**（Task 留在 `QA_PENDING` 等待重试或人工介入） |
| Repair 启动与结束 | `repair` | 启动时 `Task: QA_FAILED -> REPAIRING`；产出修复 Commit 后将旧 `QARun` 置 `STALE`，更新 `head_commit` 并 `Task: REPAIRING -> QA_PENDING` 触发 Re-QA | 超过最大 Repair 重试次数后转 `BLOCKED` 等待人工介入 |

> **为什么 Task 不单独设 `FAILED` 态**：`AgentRun`/`QARun` 记录单次执行的终态失败（`FAILED`/`TIMEOUT`/`INCONCLUSIVE`）；`Task` 在自动重试耗尽后统一落入可人工恢复的 `BLOCKED`（附带事件原因），人工排查后可从 `BLOCKED -> READY / ACTION_READY` 恢复或 `CANCELLED` 终止。

### 4.4 SQLite 核心表设计

所有状态变更均遵循**同一事务内写 `events` 表 + 更新投影表**的原子模式：

| 表名 | 核心字段 | 说明 |
| --- | --- | --- |
| `events` | `seq (PK AUTOINCREMENT)`, `type`, `entity_type`, `entity_id`, `payload_json`, `idempotency_key`, `created_at` | Append-only 事实来源 |
| `tasks` | `id`, `title`, `description`, `status`, `priority`, `acceptance_criteria_json`, `speculative_allowed`, `assigned_worktree`, `head_commit`, `retry_count`, `created_at`, `updated_at` | 任务当前投影状态 |
| `task_dependencies` | `task_id`, `depends_on_task_id`, `dep_stage` (`prep \| action \| integration`), `required_artifact_type`, `condition_json` | 区分准备、执行、集成三类依赖 |
| `snapshots` | `id`, `git_commit`, `manifest_json` (contract/config/artifact hashes), `ref_count`, `created_at`, `gc_eligible` | RCU 风格不可变快照 |
| `artifacts` | `id`, `task_id`, `kind` (`analysis \| plan \| contract \| draft \| qa_report`), `snapshot_id`, `content_path`, `status` (`VALID \| NEEDS_VALIDATION \| INVALID \| DISCARDED`), `created_at` | 认知与工程产物 |
| `read_sets` | `id`, `task_id`, `artifact_id`, `snapshot_id`, `resource_uri`, `resource_hash`, `importance` (`critical \| medium \| low`), `read_policy` (`eager \| selective \| deferred`) | 产物级读取依赖集合 |
| `agent_runs` | `id`, `task_id`, `role`, `adapter`, `status`, `worktree_path`, `base_snapshot_id`, `output_commit`, `pid`, `lease_expires_at`, `heartbeat_at`, `exit_code`, `log_path`, `result_json` | Worker 执行记录 |
| `qa_runs` | `id`, `task_id`, `agent_run_id`, `target_commit`, `phase` (`task_qa \| integration_qa`), `status`, `summary`, `report_path` | 验证历史 |
| `integrations` | source / QA / 规格 / 依赖版本、target Ref、候选与独立状态记录 | 持久化集成请求与候选 |
| `integration_validations` / `integration_approvals` / `integration_deliveries` | Run / candidate / CI 结果精确绑定、审批、CAS 旧值与 receipt | 不可变验证、审批证据与副作用恢复意图 |
| `event_cursors` | `cursor_name (PK)`, `last_seq`, `updated_at` | 客户端事件消费位点 |

---

## 5. 关键子系统设计

### 5.1 Issue Scheduler（乱序调度器）

Scheduler 以事件驱动 + 定时 Tick（例如每 1s）运行，完全确定性，不调用 LLM：

1. **Dependency Checker**：分别评估每个任务的 `prep` 依赖与 `action` 依赖是否满足，区分真实依赖（RAW）与可版本隔离的并行任务（WAR/WAW 通过独立 Worktree + Snapshot 解决）。
2. **Resource Scoreboard**：维护当前资源槽位与配额：
   - 按角色划分并发上限（如 `coding: 4`, `prep: 3`, `qa: 3`, `repair: 2`）；
   - 全局 Worktree 上限与磁盘阈值；
   - **Speculative Budget**：推测性 Preparation 的并发硬上限与优先级折扣；默认静态，opt-in measured 用实测跟踪耗时与保守失效估计限制预计浪费，数据不足回退静态规则。这不是 Token / 美元配额，见 `docs/SPECULATION.md`。
3. **Priority Calculator**：第一版采用确定性规则评分：
   `Action Ready（且阻塞下游任务越多分越高） > Repair > QA > Speculative Preparation`；必需重准备优先于新推测，Phase 6 的预算限制不弱化有效性与工程交付门禁。
4. **Issue Queue**：从可执行候选中按优先级与资源可用性动态发射任务，创建 `AgentRun` 并交给 Supervisor 执行。

### 5.2 RCU-inspired Snapshot 与两阶段推测执行

- **任务输入版本绑定（Review R1）**：`repository` 快照表示仓库发布版本，`task_result` 保存隔离任务产出，`dependency_input` 是特定任务的确定性输入；全局最新仓库快照不等于任意任务最新完成的结果。Runtime 从仓库 HEAD 按 action 依赖闭包拓扑顺序组合当前上游提交，以 Git merge-tree 检测冲突并锚定输入 Ref，不改主工作区。Preparation 与验证消费同一任务输入；通过后持久化 `validatedSnapshotId`，Action 从重验后的提交创建 Worktree 并持有 Snapshot 引用。排队期间依赖或 HEAD 变化必须重验，关键读取失效转 `REPREPARING`；Phase 0/1 直接 Action 也记录明确的输入 Snapshot。

- **Snapshot 发布不阻塞旧 Reader**：Writer（某任务的 Action/Integration）生成新 Commit 与新 Snapshot `V2` 时，正在读取 `V1` 的 Preparation Worker 继续执行，不被中断。
- **Reader 生命周期（Review R3）**：Prep / Action 通过持久化 `snapshot_pins` 按 runId 持有输入，重复释放是幂等操作，引用数不得低于活跃 pin 数。取消、超时、完成及恢复竞争同一个 finalizer，进程停止后释放读取引用，统一归还配额并删除临时 Prep / QA 工作区；正常停止等待未完成启动回滚后再关闭数据库。用户取消 Prep 将 Task 置 `BLOCKED`，不消耗重试次数；显式恢复 `READY` 后重新准备。
- **Read Set 与 Artifact DAG**：Preparation 阶段的 Agent 通过 Skill 规范产出结构化 `PreparedManifest`，显式声明每个 Artifact 依赖的资源 URI、读取时的哈希与 `read_policy`（`eager / selective / deferred`）。
- **不可变版本与局部重算（Milestone 5）**：`artifact_heads(task_id, logical_key)` 指向不可变 Artifact 版本，`artifact_dependencies` 固定输入版本 ID，Read Sets 按版本归属。文件 / 目录成员集合 / 契约哈希与保守边界检查逐产物判定并传播失效；遗漏输入数组保守失效。REPREPARING 持久化目标 / invalidKeys / expectedHeads，Worker 接收 verified retained bytes，只替换精确失效子图；激活与晚到报告重验上下文，拒绝后原子终结并释放 pin。保留产物保存原 source Snapshot 与独立 validatedSnapshot，Action 和依赖门禁只选当前有效版本；输入版本替换撤销旧结果。旧全量清单和无图执行哈希兼容，详见 `docs/ARTIFACTS.md`。
- **防静默脏读（Read Set 完整性保护）**：
  - 仅依赖 LLM 自觉声明 `read_set` 存在漏报风险，可能导致 `VALIDATING` 误判为 `VALID`（Silent Stale Read）。
  - 引擎采用**保守防御策略**：Preparation 除具体文件外须声明所属模块目录/契约文件边界；`VALIDATING` 不仅核对声明文件的哈希，还检查上游变更文件是否触及同目录契约/公共类型文件；后续可结合只读工具审计日志自动捕获实际读取的文件集合，逐步替代纯自报。
- **Validation & Selective Invalidation**：
  - 当任务的所有 `action` 依赖满足时进入 `VALIDATING`。
  - 对比任务 `base_snapshot` 与最新 `head_snapshot` 的变更资源：
    - `eager` 且关键资源变更 → 标记关联 Artifact 为 `INVALID`；
    - `selective` → **优先采用确定性文件/目录与显式契约文件哈希映射**（Phase 3 可按需接入外部代码图索引工具，不在 `@issueq/core` 内自研多语言 AST 解析器），仅失效受影响的 Artifact，其余直接复用；
    - `deferred` → 之前未读取的资源在此阶段按最新版本补读。
  - 若所有必要 Artifact 仍为 `VALID`，直接进入 `ACTION_READY`；否则进入 `REPREPARING` 只重算失效子图。

### 5.3 Completion Buffer、Git Ref 锚定与依赖顺序集成

- **Preparation 失败关闭（Review R5）**：Runtime Prep 只支持已提交的真实 Git Snapshot 与独立 Worktree，不支持合成 Snapshot / 非 Git / 主工作区执行。启动前完整核对 Git blob 映射；Worker 报告必须包含匹配的 snapshotId 和显式 artifacts / read_set（允许空数组），eager 读取哈希必须匹配输入，省略哈希由 Snapshot 补齐。拒绝缺失 / 损坏报告、不可读产物及修改 tracked source / HEAD；错误在 Run.error 中保留并阻止 Action。可读产物先复制到持久化 artifacts/<runId>/，登记绝对归档路径，再删除 Prep Worktree；Action 产物交付仍见 R7。

- **QA 版本门禁（Review R4）**：每个 QARun 有持久化 attempt 和 reportedVerdict，Task 记录当前有效 QA。只有 targetCommit = 当前 headCommit 且 attempt 有效时，结果才更新 Task 和当前 Completion；旧提交、Repair 前 QA 或过期 attempt 记为 STALE，保留历史 verdict。更新 head 时撤销旧 QA；报告缺失或损坏按退出码回退，有效结构化报告优先于退出码，超时 / 取消 / runtime error 记 INCONCLUSIVE。

- **可选自动 QA / Repair（Milestone 3）**：默认关闭，由 Scheduler 共用原子准入、角色槽位和真实 Worktree 配额派发；Task 持久化暂停、Repair 轮数、QA 基础设施重试与指数退避。Repair 在认领时原子消费预算，成功提交也不清空循环次数；自动 QA 缺失 / 非法报告必须 INCONCLUSIVE，不凭退出码通过。完整 QA 缺陷随终结意图和 QA 投影持久化，并通过 `ISSUEQ_REPAIR_INPUT_PATH` 绑定 Repair 的任务 / 目标提交。用户取消暂停后续自动调度，daemon 停止不暂停，STALE 自动 QA 取消不影响新版本预算；显式 reset 要求无活跃 Worker且不绕过其他阻塞。

- **下游执行结果有效性（M3.3）**：Run 在输入绑定时记录仓库根基线、action 依赖闭包提交及依赖边，Repair 继承当前结果的输入。上游 head 或 action 边变化与后代结果失效在同一事务落态：未集成 Task 转 BLOCKED，Run.inputValid / Completion.resultValid 为 false，撤销旧 QA 与 Artifact；晚到完成只保留历史，不发布当前 Task head。Supervisor 停止陈旧执行并在重启时核对输入，缺少可信历史输入的依赖产出保守失效。只有 `task redo` 在无活跃 Worker 时清空旧 head / Prep / Read Set 并恢复 READY，automation reset 不绕过版本阻塞；DONE 结果不回滚。根 Ref 后续移动由 Milestone 4 集成候选处理，不重新归属为隔离 Task 的输出。

- **Git Ref 锚定与 Worktree GC**：
  - Worker 在 detached HEAD Worktree 中产出的 Commit 若在 Worktree 清理后无引用指向，会被 `git gc` 回收。
  - 每次捕获到新 `outputCommit` 后，`@issueq/git` 自动写入内部引用 `refs/issueq/runs/<runId>`（并更新任务最新指针 `refs/issueq/tasks/<taskId>`），确保 Worktree 安全清理后 Commit 依然永久可寻址；待任务 `DONE` 或 `CANCELLED` 后由 GC 策略统一回收过期 Worktree 与临时 ref。
- **依赖顺序退休（而非全局 TODO 顺序）**：无依赖任务可独立交付；action 和 integration 上游必须已在相同目标交付匹配 source 版本，且目标仍含该交付。Task DONE 不是某目标交付证据；独立 Integration 记录支持多目标。
- **目标分支保护与两阶段验证**：Task 自身 `QA_PASSED` 仅证明其在各自 Base Commit 上正确。进入集成时：
  1. 从明确的 target Ref 基线构建不可变 merge candidate，隔离 Worktree 验证；首版要求主工作区 clean，拒绝任何已 checkout 的目标（默认 `refs/heads/issueq/integration`），不移动用户索引 / 文件；
  2. 在隔离工作区执行显式 CI argv；冲突、失败或修改候选的 CI 保留报告并升级人工，不自动更改主工作区；
  3. 默认人工审批绑定 source / target / candidate / CI。持久化 intent 后，Git 单事务执行目标 CAS 与 receipt 创建，再原子发布 Snapshot / DONE；互斥 Worker 完成投影，按 receipt 恢复崩溃窗口，不以相同目标值推断成功。详见 `docs/INTEGRATION.md`。

### 5.4 异构 Agent Adapter

所有启动入口先通过同一准入路径：在异步 Git / Adapter 操作前创建 `CREATED` Run 认领阶段并预留角色、Worktree 和推测预算。SQLite 部分唯一索引禁止同任务并行 Prep / Coding / Repair，并限制同提交活跃 QA。请求可传 `idempotencyKey`（CLI `--idempotency-key`）；同键同参数重放原 Run，参数变化报错，失败后新尝试使用新键。Runtime 检查 Adapter capabilities，启动后落库失败则取消 Handle、清理工作区并释放预留；客户端断开不终止已认领的启动。

`@issueq/runtime` 采用 **Handle 推送模型**（与当前实现对齐）：`start(req)` 启动 Worker 后立即返回 `AgentRunHandle`，Supervisor 持有 `pid`、监听 `done` 回调并在取消/超时时调用 `cancel()`。崩溃重启时不尝试跨进程 reattach，而是按 §3.1 探测清理孤儿进程后幂等重跑。

```typescript
export type AgentRole =
  | "planner"
  | "prep"
  | "coding"
  | "qa"
  | "repair"
  | "integrator";

export interface AgentRequest {
  runId: string;
  taskId: string;
  role: AgentRole;
  workspace: string;        // 独立 Git Worktree 路径
  baseCommit: string | null;
  snapshotId?: string;
  instructions: string;     // 拼接 Skill 规范 + 任务上下文 + Artifact 引用
  timeoutMs: number;
  logPath: string;
  env?: Record<string, string>;
}

export interface AgentRunResult {
  exitCode: number;
  timedOut?: boolean;
  summary: string;
  outputCommit?: string | null;
  artifacts?: Array<{ kind: string; path: string }>;
  tokenUsage?: { input: number; output: number };
  rawLogPath: string;
}

export interface AgentRunHandle {
  pid?: number;
  done: Promise<AgentRunResult>;
  cancel(): Promise<void>;
  activate?(beforeExecute?: () => void): Promise<void>; // 进程 Adapter 的落库后执行屏障
}

export interface AgentAdapter {
  readonly name: string;
  readonly capabilities: readonly AgentRole[];
  start(req: AgentRequest): Promise<AgentRunHandle>;
}
```

首批实现 3 类 Adapter：
- `MockAdapter`：用于确定性单测、调度器压测与故障恢复测试（零 LLM 费用）。
- `ShellAdapter`：用于执行确定性本地脚本（Lint、Test、CI Runner），超时执行 `SIGTERM -> SIGKILL` 兜底并上报 `timedOut: true`。（安全边界：仅用于受控确定性命令，禁止把不受信任的外部文本直接拼入 shell 命令。）
- `CliAgentAdapter`（配置化模板）：支持调用本机 CLI Coding Agent（如 `claude -p ...`、`codex exec ...`、`opencode ...`），通过标准输入/文件传 prompt、stdout/stderr 落盘 `.issueq/logs/`、优先解析结构化输出产物判定结果。

---

## 6. 统一接口契约：CLI / Skills / MCP 与插件

### 6.1 1:1 动作映射表

业务语义由 Core / Runtime 提供，CLI 与外围工具共享契约。下表为概念映射；已实现 MCP / dsh 工具仅从 `RPC_METHODS` 生成，命名为 `issueq_` + RPC 名中句点替换为下划线，默认仅查询，写工具显式开放。`init`、daemon 启动及 CLI 便捷命令保留 CLI 入口，完整使用见 `docs/ECOSYSTEM.md`。

| Service 方法 | CLI 命令 | 概念 Tool 映射 | 同步/异步 |
| --- | --- | --- | --- |
| `workflow.init` | `issueq init` | `workflow_init` | 同步 |
| `daemon.status` | `issueq daemon status` | `daemon_status` | 同步 |
| `task.create` | `issueq task create` | `task_create` | 同步 |
| `task.list` | `issueq task list` | `task_list` | 同步 |
| `task.get` | `issueq task get <id>` | `task_get` | 同步 |
| `task.update` | `issueq task update <id>` | `task_update` | 同步 |
| `task.addDependency` | `issueq task dep add` | `task_dep_add` | 同步 |
| `task.prepare` | `issueq task prepare <id>` | `task_prepare` | 异步（返回 `runId`） |
| `task.validate` | `issueq task validate <id>` | `task_validate` | 同步/异步 |
| `task.execute` | `issueq task execute <id>` | `task_execute` | 异步（返回 `runId`） |
| `run.spawn` | `issueq run spawn` | `run_spawn` | 异步（返回 `runId`） |
| `run.status` | `issueq run status <runId>` | `run_status` | 同步 |
| `run.wait` | `issueq run wait <runId>` | — (CLI 便捷命令) | 阻塞等待 |
| `run.cancel` | `issueq run cancel <runId>` | `run_cancel` | 同步 |
| `snapshot.create` | `issueq snapshot create` | `snapshot_create` | 同步 |
| `snapshot.get` | `issueq snapshot get <id>` | `snapshot_get` | 同步 |
| `artifact.register` | `issueq artifact register` | `artifact_register` | 同步 |
| `artifact.list` | `issueq artifact list` | `artifact_list` | 同步 |
| `qa.submit` | `issueq qa submit <taskId>` | `qa_submit` | 异步（返回 `qaRunId`） |
| `event.read` | `issueq event read` | `event_read` | 同步 |
| `integration.request` | `issueq integration request <taskId>` | `integration_request` | 异步 |
| `integration.get/list` | `issueq integration status/list` | `integration_get/list` | 同步 / 离线只读 |
| `integration.approve` | `issueq integration approve <reqId>` | `integration_approve` | 同步接受审批，异步交付 |

### 6.2 CLI 机器可读契约

- 所有命令支持 `--json`；当检测到非 TTY 环境或环境变量 `ISSUEQ_OUTPUT=json` 时默认输出单行/紧凑 JSON。
- 统一 JSON Envelope：
  ```json
  { "ok": true, "data": { ... }, "meta": { "seq": 42, "timestamp": "..." } }
  { "ok": false, "error": { "code": "INVALID_STATE_TRANSITION", "message": "...", "details": {} } }
  ```
- 统一退出码：`0` 成功、`2` 参数/Schema 错误、`3` 状态冲突/依赖未满足、`4` 资源不存在、`5` Daemon 不可达、`1` 内部错误。

### 6.3 Skills 体系规划

`skills/` 目录与 CLI 同步演进，指导跨 Harness Agent 如何与 IssueQ 协作：

| Skill | 目标角色 | 核心职责 |
| --- | --- | --- |
| `skills/issueq-planner` | Main Agent | 拆解需求为 Task DAG，显式区分 `prep`/`action`/`integration` 依赖与验收标准，调用 `issueq task create` / `dep add` |
| `skills/issueq-preparation` | Prep Worker | 在依赖未就绪时做只读分析/规划/隔离草稿，按 Schema 输出 `artifacts`、`read_set` 与 `read_policy`，并注册回引擎 |
| `skills/issueq-worker` | Coding Worker | 消费已验证的 Preparation Artifact，在指定 Worktree 完成实现并提交 Commit，不碰主分支合并 |
| `skills/issueq-review` | QA Worker | 基于验收标准与 Diff 执行静态检查、测试与语义 Review，产出结构化 QA 报告与 PASS/FAIL 结论 |
| `skills/issueq-repair` | Repair Worker | 消费 `QA_FAILED` 报告与失败日志，在隔离 Worktree 修复并提交新 Commit 触发自动 Re-QA |
| `skills/issueq-integrate` | Integrator / Main | 审阅 Merge Candidate、冲突报告与最终 CI 结果，执行审批或人工升级 |

---

## 7. Monorepo 工程结构与技术栈

### 7.1 技术栈选型

- **语言与运行时**：TypeScript（strict, ESM）+ Node.js >= 22
- **包管理**：pnpm workspace
- **持久化**：SQLite（`better-sqlite3`，同步事务 + WAL 模式，极适合本地状态机与 Event Store 的原子提交；纯 SQL 版本化 migration，零 ORM 黑盒）
- **Schema 校验**：Zod（同时导出 JSON Schema 供 Skills 和 MCP 使用）
- **CLI 框架**：Commander
- **测试框架**：Vitest（单测 + 基于临时 Git 仓库与 `MockAdapter` 的端到端集成测试）

### 7.2 目录结构

```text
IssueQ/
├── DESIGN.md
├── TODO.md
├── AGENTS.md
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── packages/
│   ├── protocol/               # Zod Schemas、类型、事件定义、错误码、RPC 契约
│   ├── core/                   # 状态机、Event Store、SQLite 投影、Task/Artifact DAG、Scheduler、Speculative Engine
│   ├── git/                    # Git Worktree、Snapshot、Diff、Merge Candidate
│   ├── runtime/                # Supervisor Daemon、Unix Socket IPC、AgentManager、Adapters、Recovery
│   ├── cli/                    # `issueq` 可执行入口、命令映射、JSON/TTY 输出
│   ├── mcp/                    # 薄适配层：protocol + DaemonClient 的 MCP stdio Server
│   └── dsh-plugin/             # 薄适配层：dsh Cordis 工具注册
├── skills/
│   ├── issueq-planner/SKILL.md
│   ├── issueq-preparation/SKILL.md
│   ├── issueq-worker/SKILL.md
│   ├── issueq-review/SKILL.md
│   ├── issueq-repair/SKILL.md
│   └── issueq-integrate/SKILL.md
├── benchmarks/                 # [Phase 6] 四组策略对照实验脚本（Baseline / Eager / Selective / Deferred）
└── docs/
    └── 面向Coding_Agent的异步乱序多Agent执行引擎.md
```

---

## 8. 分阶段演进总览

| 阶段 | 核心目标 | 关键交付 | 验收核心 |
| --- | --- | --- | --- |
| **Phase 0** | 最小执行闭环 | Monorepo、`protocol`、SQLite Event Store、三套状态机及联动、Worktree + Ref 锚定、Supervisor Daemon、`issueq` CLI、Mock/Shell/CLI Adapter、基础 Skills | Main Agent 通过 CLI 创建任务并触发后台独立 Coding/QA Worker；终端退出后后台仍继续运行并可恢复查询 |
| **Phase 1** | 乱序任务调度 | Task DAG、Dependency Checker、Issue Queue、Resource Scoreboard、Worker Pool、Completion Buffer | 多任务按依赖与资源动态乱序发射，慢任务不阻塞独立任务 |
| **Phase 2** | 两阶段推测执行 | `PREPARING/PREPARED/VALIDATING` 状态流转、Snapshot、Read Set 与保守防脏读校验、Deferred Read、Preparation Skill | Task B 在 Task A 未完成时提前准备；A 完成后自动验证 B 的 Read Set 再决定复用或重算 |
| **Phase 3** | 选择性失效与增量重算 | Artifact DAG、文件/目录与契约哈希映射（按需接入外部代码图）、Selective Invalidation、局部 Reprepare | 上游资源变化仅失效受影响的认知 Artifact，未受影响产物直接复用 |
| **Phase 4** | QA 与 Repair 自动闭环 | QA/Repair Worker 自动化流转、失败重试上限、STALE QA 取消、异常恢复 | QA 失败自动派发 Repair，修复提交后自动 Re-QA |
| **Phase 5** | 安全集成与工程交付 | Integration Queue、Merge Candidate、冲突检测、集成后 CI、独立集成分支/工作区保护、人工审批门禁 | 多乱序任务按依赖安全合并到目标分支并保留完整审计证据 |
| **Phase 6** | 推测优化与基准评测 | durable 指标、可选有界预算、规格过时取消/回收、四组真实子进程策略对照 | 校验内容与测量成本；收益不足时不扩大推测，不将受控 workload 宣称为 LLM 收益 |
| **生态扩展** | 跨宿主封装（按需穿插） | `packages/mcp`、`packages/dsh-plugin`、Harness Hooks 模板 | 零核心逻辑改动完成 MCP / 插件封装 |

> **0.4 后的实施顺序（2026-12-06）**：保留 Phase 编号描述能力，Milestone 按交付目标重新划分：Milestone 3 优先完成 Phase 4 的自动 QA/Repair、独立循环预算、取消恢复与下游结果版本有效性；Milestone 4 完成 Phase 5 的隔离候选、CI、版本绑定审批和可恢复交付；Milestone 5 完成 Phase 3 的产物级依赖、选择性失效与局部重算。Phase 6 的端到端测量贯穿上述阶段，动态推测预算在对照数据基础上实现。具体未完成任务见 `TODO.md`，完成记录归档到 `RELEASE_NOTE.md`。

开发分支 M3–M5 与 B1–B3 已完成并归档，尚未创建新 Tag。测量表明并非所有推测策略都更快，因此默认保持静态预算；B3 不取消无关版本变更下的旧 Snapshot Reader，但任务规格变更必须全量重准备并拒绝晚到旧报告。
