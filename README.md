# IssueQ

> 面向 Coding Agent 的本地优先、跨 Harness、异步乱序多 Agent 执行与认知调度引擎。

**核心原则：Agent 负责智能决策，确定性程序负责状态机、调度、隔离与集成。**

IssueQ 借鉴现代 CPU 的 **Out-of-Order Execution（乱序执行）**、**RCU-inspired Snapshot** 与 **Speculative Execution（推测执行）**，将传统的串行单 Agent 开发升级为多 Worker 异步并行协作系统：核心引擎与后台常驻 Supervisor 独立运行，交互层以 **`CLI (--json)` + `Skills`** 首发，并为后续 MCP Server / 插件宿主保持薄适配扩展面。

---

## 当前状态（Phase 0 预备 Demo 骨架）

项目目前处于 **Milestone 0（Phase 0）基础闭环搭建阶段**，已具备可编译、可测试、可运行的 Monorepo 垂直骨架：

- **已跑通**：
  - 统一契约层 `@issueq/protocol`（Zod Schema、领域枚举、统一 JSON 信封、错误码与退出码映射、JSON-RPC 2.0 帧）
  - 核心引擎层 `@issueq/core`（SQLite WAL + 版本化 SQL Migration、Append-only `EventStore` 与命名游标、`Task` / `AgentRun` / `QARun` 三套正交状态机、事务化 `IssueQService`）
  - Git 隔离层 `@issueq/git`（基于 `execFile("git", ...)` 的安全封装与 `WorktreeManager`）
  - 运行时层 `@issueq/runtime`（`SupervisorDaemon` Unix Domain Socket JSON-RPC 服务、启动期孤儿 Run 恢复、`DaemonClient`、`AdapterRegistry`、`MockAdapter`、`ShellAdapter`）
  - 命令行层 `@issueq/cli`（`init` / `daemon` / `task` / `run` / `qa` / `event`，支持自动拉起后台 Daemon 与 `--json` 结构化输出）
  - 初版跨 Harness Skills（`skills/issueq-planner`、`skills/issueq-worker`、`skills/issueq-review`）
- **建设中（Milestone 0 剩余收口项，详见 `TODO.md`）**：
  - `Task` / `AgentRun` / `QARun` 之间的自动状态联动与 Worktree Commit 捕获
  - `CliAgentAdapter`（接入本机 Claude / Codex / OpenCode 等 Coding Agent CLI）
  - Daemon 单例锁、Worker 心跳租约与超时强杀兜底、`issueq run wait`、CLI 端到端集成测试

---

## 架构总览

```text
+-------------------------------------------------------------------+
| 交互与指导层（薄适配层）                                           |
|   @issueq/cli (Commander, TTY / --json)     skills/*/SKILL.md     |
|   [后续规划] @issueq/mcp  |  @issueq/dsh-plugin  |  Harness Hooks |
+-------------------------------+-----------------------------------+
                                | Unix Socket JSON-RPC 2.0 (DaemonClient)
                                | (当前 Phase 0 本地 init / 只读 / CRUD 直连 Service)
                                v
+-------------------------------------------------------------------+
| 运行时与隔离层                                                     |
|   @issueq/runtime: SupervisorDaemon / AdapterRegistry             |
|                    MockAdapter / ShellAdapter (/ CliAgentAdapter) |
|   @issueq/git:     execFile("git") / WorktreeManager              |
+-------------------------------+-----------------------------------+
                                |
                                v
+-------------------------------------------------------------------+
| 核心引擎层 (@issueq/core)                                          |
|   IssueQService (单事务: 写 events + 更新 SQLite 投影表)           |
|   State Machines (Task / AgentRun / QARun) | EventStore (WAL)     |
+-------------------------------+-----------------------------------+
                                |
                                v
+-------------------------------------------------------------------+
| 契约层 (@issueq/protocol，零 IO)                                   |
|   Zod Schemas / Enums / IssueQError & Exit Codes / RPC Envelopes  |
+-------------------------------------------------------------------+
```

### 包结构与职责

| 目录 / 包 | 说明 |
| --- | --- |
| `packages/protocol` (`@issueq/protocol`) | 单一事实契约：Zod Schema、枚举、错误码、CLI 退出码映射、统一响应信封与 JSON-RPC 2.0 协议 |
| `packages/core` (`@issueq/core`) | SQLite（`better-sqlite3` WAL 模式）持久化、SQL Migrations、`EventStore`、三套状态机与 `IssueQService` |
| `packages/git` (`@issueq/git`) | 无 shell 拼接的 Git 基础操作与独立 Worktree 管理（`.issueq/worktrees/`） |
| `packages/runtime` (`@issueq/runtime`) | 后台常驻 `SupervisorDaemon`、Unix Socket JSON-RPC Server、`DaemonClient` 与 `AgentAdapter` 体系 |
| `packages/cli` (`@issueq/cli`) | `issueq` 命令行入口、后台 Daemon 自动拉起、TTY 与 `--json` 输出渲染 |
| `skills/` | 跨 Harness 工作方法规范（`issueq-planner`、`issueq-worker`、`issueq-review`） |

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
- pnpm（workspace 配置已允许 `better-sqlite3` 与 `esbuild` 原生构建）

### 安装、编译与测试

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

> 提示：Workspace 包通过 `./dist/index.js` 导出，修改源码后请先执行 `pnpm build` 再运行 `pnpm test` 或 `pnpm issueq`。

### 最小预备 Demo 体验

以下示例在任意临时或目标 Git 仓库中验证「初始化 → 创建任务 → 后台异步启动 Worker → 查询状态与事件流」闭环（将 `/path/to/repo` 替换为你的目标目录）：

```bash
# 1. 初始化 .issueq/ 工作区
pnpm issueq --cwd /path/to/repo init

# 2. 创建任务（可附加 --json 获取机器可读信封）
pnpm issueq --cwd /path/to/repo task create \
  --title "Implement health check endpoint" \
  --description "Add /healthz route with unit tests" \
  --priority 80 \
  --criteria "GET /healthz returns 200 OK" \
  --json

# 3. 异步拉起 Worker（若 Supervisor 未运行会自动在后台启动；立即返回 runId）
pnpm issueq --cwd /path/to/repo run spawn \
  --task <TASK_ID> \
  --role coding \
  --adapter mock \
  --json

# 4. 查询 Worker 运行状态与增量事件流（支持持久化命名游标）
pnpm issueq --cwd /path/to/repo run status <RUN_ID> --json
pnpm issueq --cwd /path/to/repo event read --cursor main-agent --json

# 5. 查看或停止后台 Supervisor Daemon
pnpm issueq --cwd /path/to/repo daemon status --json
pnpm issueq --cwd /path/to/repo daemon stop
```

### 机器可读输出契约

当传入 `--json`、设置 `ISSUEQ_OUTPUT=json` 或处于非 TTY 管道环境时，CLI 自动输出统一 JSON 信封：

```json
{ "ok": true, "data": { ... }, "meta": { "timestamp": "..." } }
{ "ok": false, "error": { "code": "INVALID_STATE_TRANSITION", "message": "..." }, "meta": { "timestamp": "..." } }
```

规范退出码：`0` 成功 · `2` 参数/Schema 错误 · `3` 状态冲突/依赖未满足 · `4` 资源不存在/未初始化 · `5` Daemon 不可达 · `1` 内部错误。

---

## 文档导航

- [DESIGN.md](./DESIGN.md) — 整体分层架构、三套状态机、SQLite 表结构、乱序调度与推测执行设计
- [TODO.md](./TODO.md) — 分阶段实施路线（Milestone 0 ~ 3 与生态封装）
- [AGENTS.md](./AGENTS.md) — 面向 Coding Agent 的仓库开发约束与工程约定
- [docs/面向Coding_Agent的异步乱序多Agent执行引擎.md](./docs/面向Coding_Agent的异步乱序多Agent执行引擎.md) — 原始概念与理论构想
