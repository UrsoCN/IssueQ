# IssueQ

> 面向 Coding Agent 的本地优先、跨 Harness、异步乱序多 Agent 执行与认知调度引擎。

**核心原则：Agent 负责智能决策，确定性程序负责状态机、调度、隔离与集成。**

IssueQ 借鉴现代 CPU 的 **Out-of-Order Execution（乱序执行）**、**RCU-inspired Snapshot** 与 **Speculative Execution（推测执行）**，将传统的串行单 Agent 开发升级为多 Worker 异步并行协作系统：核心引擎与后台常驻 Supervisor 独立运行，交互层提供 **`CLI (--json)` + `Skills`**，以及按需启用的 MCP Server、DeepSeek Harness 插件与 Hooks 薄封装。

---

## 当前状态（0.5 / Core Review 已完成）

项目已完成 **Milestone 0（最小执行闭环，Tag `0.1`）**、**Milestone 1（乱序任务调度器，Tag `0.2`）** 与 **Milestone 2（两阶段推测准备与 RCU Snapshot，Tag `0.3`）**，详见 `RELEASE_NOTE.md`：

**0.4** 完成 R1–R12 的正确性与运维补强：验证后的依赖输入和 Prep 产物交付、原子准入 / 终结与崩溃恢复、严格配置、完整队列扫描、产物依赖门禁、持久化诊断与受保护的 GC。全量 35 个测试文件 / 166 个用例通过；1 万节点链的本机 Tick 基准约 36ms，测量范围见 `benchmarks/README.md`。

- **已完成（Milestone 0 ~ Milestone 2）**：
  - 统一契约层 `@issueq/protocol`（Zod Schema、领域枚举、统一 JSON 信封、错误码与退出码映射、JSON-RPC 2.0 帧、Task DAG / Scoreboard / Scheduler / Completion Buffer / Snapshot / Artifact / `PreparedManifest` 契约）
  - 核心引擎层 `@issueq/core`（SQLite WAL + 版本化 SQL Migration、Append-only `EventStore` 幂等键与命名游标、`Task` / `AgentRun` / `QARun` 三套正交状态机、Task DAG 环检测与 `DependencyChecker`、`ResourceScoreboard`（含 `speculativeBudget`）、`PriorityCalculator` / `IssueQueue`、`CompletionBuffer`、RCU `SnapshotManager`、`SnapshotValidator` 防静默脏读校验器与事务化 `IssueQService`）
  - Git 隔离层 `@issueq/git`（基于 `execFile("git", ...)` 的安全封装、`WorktreeManager` 与过期回收、Commit 捕获、`refs/issueq/*` Ref 锚定及确定性 Git 文件哈希快照捕获）
  - 运行时层 `@issueq/runtime`（`SupervisorDaemon` 单例锁、Unix Domain Socket JSON-RPC 服务、事件驱动 + 周期 Tick `SchedulerLoop`、自动 RCU Snapshot 发布与两阶段 Preparation/Validation 调度联动、独立 QA Worktree 评审闭环、租约心跳与超时强杀、重启期孤儿进程 `SIGTERM -> SIGKILL` 崩溃恢复、`DaemonClient`、`MockAdapter` / `ShellAdapter` / `CliAgentAdapter`）
  - 命令行层 `@issueq/cli`（`init` / `status` / `daemon` / `task`（含 `dep` / `prepare` / `validate`） / `scheduler` / `snapshot` / `artifact` / `run`（含 `wait`） / `qa` / `event`，支持自动拉起后台 Daemon、运行期 RPC 写路由与 `--json` 结构化输出）
  - 跨 Harness Skills（`skills/issueq-planner`、`skills/issueq-preparation`、`skills/issueq-worker`、`skills/issueq-review`、`skills/issueq-repair`、`skills/issueq-integrate`）
- **已交付的后续里程碑（详见 `RELEASE_NOTE.md`）**：
  - Milestone 3：自动 QA/Repair 与下游结果版本保护；Milestone 4：安全集成与交付；Milestone 5：Artifact DAG 与局部重算，测量先于动态推测优化。

**0.5** 覆盖 Milestone 3–5、B1–B3 与 Review H1–H6：默认关闭的自动 QA/Repair 和结果版本保护；独立 Integration 队列、隔离候选 CI、精确审批与 receipt-backed CAS 交付；不可变 Artifact DAG 和实际局部重准备；工作流指标、内容校验的四组子进程对照及可选有界推测。推测不承诺普遍提速或真实 LLM 收益。配置见 `docs/CONFIGURATION.md`，交付见 `docs/INTEGRATION.md`，产物见 `docs/ARTIFACTS.md`，测量与策略见 `docs/METRICS.md`、`docs/SPECULATION.md` 和 `benchmarks/README.md`。

本版本同时完成输出 / 恢复 / 写屏障加固、热路径与启动新鲜性、强类型 RPC / 共享发现，以及不推进游标的 `event.wait` 与高效 `run wait`（见 `docs/RPC.md`）。0.5 发布时 69 个测试文件 / 369 个用例、覆盖率与 OpenCode / DeepSeek Harness 真实 release 门禁通过。

生态收尾已提供 `@issueq/mcp` stdio Tools / 可选事件通知、`@issueq/dsh-plugin` 的实际 Cordis 工具接入，以及可重放的 Hooks 提示模板。默认查询、显式开放写方法；复用同一个 daemon 和协议，不增加核心状态机或数据库迁移。接入配置见 [生态接入](docs/ECOSYSTEM.md)，当前无剩余实施待办。

---

## 架构总览

```mermaid
flowchart TB
    subgraph L1["交互与指导层（薄适配层）"]
        direction LR
        CLI["@issueq/cli<br/>status · task dep/prepare/validate<br/>scheduler · snapshot · artifact · TTY / --json"]
        Skills["skills/*/SKILL.md<br/>Planner · Preparation · Worker · Review · Repair · Integrate"]
        Ecosystem["生态薄封装<br/>@issueq/mcp · @issueq/dsh-plugin · Harness Hooks"]
    end

    subgraph L2["运行时与隔离层"]
        direction LR
        Runtime["@issueq/runtime<br/>SupervisorDaemon · SchedulerLoop · DaemonClient<br/>AdapterRegistry（Mock / Shell / CliAgent）"]
        Git["@issueq/git<br/>execFile git · WorktreeManager<br/>Commit / Ref 锚定 &amp; 文件哈希快照"]
    end

    subgraph L3["核心引擎层（@issueq/core）"]
        direction LR
        Service["IssueQService &amp; CompletionBuffer<br/>单事务：写 events + 更新投影表"]
        Sched["Task DAG / DependencyChecker<br/>ResourceScoreboard · PriorityCalculator / IssueQueue"]
        Spec["RCU SnapshotManager · Artifacts &amp; ReadSet<br/>SnapshotValidator（保守防静默脏读）"]
        Store["三套状态机（Task / AgentRun / QARun）<br/>EventStore（SQLite WAL · 命名游标 · 幂等键）"]
    end

    subgraph L4["契约层（@issueq/protocol，零 IO）"]
        Protocol["Zod Schemas · 领域枚举<br/>IssueQError 与退出码 · JSON-RPC 2.0 信封"]
    end

    Skills -.->|"指导调用"| CLI
    CLI -->|"Unix Socket JSON-RPC 2.0"| Runtime
    CLI -.->|"init / 只读查询"| Service
    Ecosystem -->|"复用 Client 与契约"| Runtime

    Runtime --> Git
    Runtime --> Service
    Runtime --> Sched
    Runtime --> Spec
    Service --- Store
    Sched --> Service
    Spec --> Service
    Service --> Protocol
    Sched --> Protocol
    Spec --> Protocol
    Store --> Protocol
    Git --> Protocol

```

### 包结构与职责

| 目录 / 包 | 说明 |
| --- | --- |
| `packages/protocol` (`@issueq/protocol`) | 单一事实契约：Zod Schema、枚举、错误码、CLI 退出码映射、统一响应信封与 JSON-RPC 2.0 协议 |
| `packages/core` (`@issueq/core`) | SQLite（`better-sqlite3` WAL 模式）持久化、SQL Migrations、`EventStore`、三套状态机与 `IssueQService` |
| `packages/git` (`@issueq/git`) | 无 shell 拼接的 Git 基础操作与独立 Worktree 管理（`.issueq/worktrees/`） |
| `packages/runtime` (`@issueq/runtime`) | 后台常驻 `SupervisorDaemon`、Unix Socket JSON-RPC Server、`DaemonClient` 与 `AgentAdapter` 体系 |
| `packages/cli` (`@issueq/cli`) | `issueq` 命令行入口、后台 Daemon 自动拉起、TTY 与 `--json` 输出渲染 |
| `packages/mcp` (`@issueq/mcp`) | MCP stdio 工具、明确开放写方法、可选只读事件通知 |
| `packages/dsh-plugin` (`@issueq/dsh-plugin`) | dsh `0.2.2-rc.5` Cordis 工具注册，复用 RPC Schema 与客户端 |
| `examples/hooks` | 空闲 / 工具调用后的 QA 与审批提示模板，宿主管理消费 seq |
| `skills/` | 跨 Harness 工作方法规范（`issueq-planner`、`issueq-preparation`、`issueq-worker`、`issueq-review`、`issueq-repair`、`issueq-integrate`） |

### 目标仓库状态目录（`.issueq/`）

在任意目标仓库运行 `issueq init` 后会创建 `.issueq/`（建议加入 `.gitignore`）：

```text
.issueq/
├── config.json          # 角色并发配额与默认 Adapter 配置
├── issueq.db            # SQLite 状态数据库（WAL 模式）
├── supervisor.pid       # 后台 Supervisor 进程信息
├── supervisor.sock      # 本地 Unix Domain Socket
├── worktrees/           # 隔离的 Git Worktree 目录
├── artifacts/           # 认知与执行产物归档目录
└── logs/                # Worker 原始执行日志
```

---

## 快速开始

### 环境要求

- Node.js `>= 22`
- 0.5 受验证平台为 Linux；macOS / Windows 的限制见 `docs/TESTING.md`
- pnpm（workspace 配置已允许 `better-sqlite3` 与 `esbuild` 原生构建）

### 安装、编译与测试

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

日常 TDD 可以使用源码测试的快速反馈入口：

```bash
pnpm test:watch        # 单元 + 集成测试，直接加载源码
pnpm test:unit         # 纯规则与脚本支撑代码
pnpm test:integration  # SQLite / Git / runtime 协作
pnpm test:e2e          # 自动构建并运行 CLI 跨进程 E2E
pnpm test:ci           # 完整类型检查、lint、全量测试与覆盖率门槛
```

测试分层、资源清理、覆盖率与 Red → Green → Refactor 流程见 [测试与 TDD 工作流](docs/TESTING.md)。Workspace 的生产导出仍为 `./dist/index.js`；`pnpm test` 和 `pnpm test:e2e` 自动构建，调用 `pnpm issueq` 前需手动构建。

### 可选：真实 Agent Smoke Test

支持 **OpenCode v2+** 和 **DeepSeek Harness（`dsh headless`）**。在项目根目录的 `.env` 中保留 `DEEPSEEK_API_KEY`，增加平台选择参数（模板见 [.env.example](.env.example)）：

```dotenv
ISSUEQ_SMOKE_PLATFORM=all
```

| 参数值 | 测试入口 |
| --- | --- |
| `none` | 禁用真实测试，未设置时默认使用此值 |
| `opencode` | OpenCode v2+ 的非交互运行入口 |
| `deepseek-harness` | DeepSeek Harness 的 `dsh headless` 入口 |
| `all` | 顺序测试全部已安装、受支持的入口 |

可以单独运行 smoke 或只检查配置与应用版本：

```bash
pnpm build
node scripts/agent-smoke.mjs
node scripts/agent-smoke.mjs --check
# 临时覆盖 .env 的平台选择
node scripts/agent-smoke.mjs --platform deepseek-harness
```

每个入口通过 `CliAgentAdapter` 启动真实 Coding Worker，在临时 Git Worktree 中修复函数、运行 3 个测试并提交，再启动独立 QA Worker 生成结构化报告；同时检查提交 / Ref 捕获、Task / Completion 状态及主工作区隔离。OpenCode 使用私有服务与临时配置，Harness 使用临时 profile；结束或失败时清理临时目录，输出脱敏结果与模型使用量，凭据仅用于内存中的请求和子进程环境。

`pnpm release` 和 `pnpm release --dry-run` 在 build / typecheck / lint / test 后检查此配置：启用且有 key、支持的应用时运行真实 smoke；禁用、缺 key 或应用不可用时输出明确的跳过原因。已启动的 smoke 失败会阻止版本同步。`--dry-run` 仅禁止写入版本号，仍会执行已启用的真实测试并产生 API 用量；`--check` 不请求模型。默认 `pnpm test` 只运行本地回归测试。

模型从账户可用列表中选择，优先使用 Flash；可通过 `ISSUEQ_SMOKE_MODEL` 指定模型 ID，通过 `ISSUEQ_SMOKE_OPENCODE_COMMAND` / `ISSUEQ_SMOKE_DEEPSEEK_COMMAND` 指定可执行文件，原 `ISSUEQ_SMOKE_COMMAND` 仍作为 OpenCode 的兼容别名。设置支持 `.env` 和环境变量，环境变量优先。

### 最小预备 Demo 体验

以下示例在任意临时或目标 Git 仓库中验证「初始化 → 创建任务 → 后台异步启动 Worker → 查询状态与事件流」闭环（将 `/path/to/repo` 替换为你的目标目录）：

```bash
# 1. 初始化 .issueq/ 工作区
pnpm issueq --cwd /path/to/repo init

# 2. 创建任务与 DAG 依赖（可附加 --json 获取机器可读信封）
pnpm issueq --cwd /path/to/repo task create \
  --id TASK-A \
  --title "Implement health check endpoint" \
  --description "Add /healthz route with unit tests" \
  --priority 80 \
  --criteria "GET /healthz returns 200 OK" \
  --json

pnpm issueq --cwd /path/to/repo task create \
  --id TASK-B \
  --title "Add integration test for /healthz" \
  --priority 60 \
  --json

pnpm issueq --cwd /path/to/repo task dep add TASK-B --on TASK-A --stage action --json

# 3. 启动自动乱序调度器（或使用 run spawn 手动拉起单个 Worker）
pnpm issueq --cwd /path/to/repo scheduler start --json

# 4. 查看全局调度状态（队列、记分板、活跃 Worker、Completion Buffer）与增量事件流
pnpm issueq --cwd /path/to/repo status --json
pnpm issueq --cwd /path/to/repo event read --cursor main-agent --json

# 5. 查看或停止后台 Supervisor Daemon
pnpm issueq --cwd /path/to/repo daemon status --json
pnpm issueq --cwd /path/to/repo daemon stop
```

### 机器可读输出契约

配置与运维入口：

```bash
pnpm issueq --cwd /path/to/repo config validate --json
pnpm issueq --cwd /path/to/repo config show --json
pnpm issueq --cwd /path/to/repo gc --json
pnpm issueq --cwd /path/to/repo gc --apply --json
```

`status` 同时提供诊断、依赖阻塞原因、活跃预留和磁盘占用。`maxWorktrees` 包含完成后保留的工作区；配置生效规则与 GC 的保护范围见 `docs/CONFIGURATION.md` 和 `docs/MAINTENANCE.md`。

当传入 `--json`、设置 `ISSUEQ_OUTPUT=json` 或处于非 TTY 管道环境时，CLI 自动输出统一 JSON 信封：

```json
{ "ok": true, "data": { ... }, "meta": { "timestamp": "..." } }
{ "ok": false, "error": { "code": "INVALID_STATE_TRANSITION", "message": "..." }, "meta": { "timestamp": "..." } }
```

规范退出码：`0` 成功 · `2` 参数/Schema 错误 · `3` 状态冲突/依赖未满足 · `4` 资源不存在/未初始化 · `5` Daemon 不可达 · `1` 内部错误。

---

## 版本与发布规范

- **Git Tag 格式**：所有里程碑 / 版本 Tag 统一采用 `MAJOR.MINOR` 格式（如 `0.1`、`0.2`、`1.0`），不添加 `v` 前缀或第三位修订号。
- **包版本号规则**：根目录与 `packages/*` 下所有 `package.json` 的 `version` 统一采用 `MAJOR.MINOR.LAST_COMMIT_DATE` 格式（例如 `0.1.261205`），其中 `MAJOR.MINOR` 取自当前可达的最近 Git Tag，`PATCH` 为最近一次提交的 `YYMMDD` 日期。请勿手工修改各子包版本号。
- **提交 / 发布前检查**：提交前手动运行发布脚本：

```bash
pnpm release            # 依次执行 build / typecheck / lint / test，并同步所有 package.json 版本
pnpm release --dry-run  # 仅运行全部检查并预览目标版本，不改写 package.json
pnpm release --prepare 0.4  # 新版本：运行全部门禁，并按待创建的 Tag 同步版本
```

新版本先执行 `--prepare MAJOR.MINOR`（可加 `--dry-run` 预览），提交检查通过的代码、文档和版本文件，再在该提交上创建对应的 annotated Tag。目标必须比当前可达版本新且尚不存在；脚本不会创建或移动 Tag。Tag 建立后，普通 `pnpm release` 再次按可达 Tag 推导版本。跨日期提交时重新同步日期部分。真实 Harness smoke 的配置与调用规则对 `--prepare` 同样适用。

---

## 文档导航

- [RELEASE_NOTE.md](./RELEASE_NOTE.md) — 各里程碑发布摘要与阶段性 Checkpoint 记录
- [DESIGN.md](./DESIGN.md) — 整体分层架构、三套状态机、SQLite 表结构、乱序调度与推测执行设计
- [TODO.md](./TODO.md) — 尚未完成的核心加固与按需生态封装
- [AGENTS.md](./AGENTS.md) — 面向 Coding Agent 的仓库开发约束与工程约定
- [docs/TESTING.md](./docs/TESTING.md) — 测试分层、TDD 循环、测试类型检查、覆盖率与 CI
- [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) — 配置校验、热更新与重启范围
- [docs/MAINTENANCE.md](./docs/MAINTENANCE.md) — 诊断、磁盘配额与 GC 保留策略
- [docs/RPC.md](./docs/RPC.md) — 强类型 RPC、共享 Daemon 发现与启动边界
- [docs/面向Coding_Agent的异步乱序多Agent执行引擎.md](./docs/面向Coding_Agent的异步乱序多Agent执行引擎.md) — 原始概念与理论构想
