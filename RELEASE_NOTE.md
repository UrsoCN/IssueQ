# Release Notes

本文档记录 IssueQ 各里程碑（Milestone）的阶段性发布摘要。版本与 Tag 规则见 `README.md` 与 `AGENTS.md`。

---

## 0.1 (2026-12-05) — Milestone 0 / Phase 0 最小执行闭环

**Checkpoint Tag**：`0.1`（包版本号：`0.1.261205`）

Milestone 0 完成了 IssueQ 本地优先异步多 Agent 执行引擎的基础设施与最小端到端闭环：支持 `issueq init` 初始化工作区、创建结构化任务、自动拉起后台常驻 `SupervisorDaemon` 在独立 Git Worktree 中异步执行 Coding / QA Worker，并在客户端退出后持续推进状态、捕获 Commit 与记录可增量消费的事件流。

### 核心交付摘要

- **Monorepo 与工程基建**
  - 建立严格 ESM（`NodeNext`）的 pnpm Workspace 五包分层架构：`@issueq/protocol`、`@issueq/core`、`@issueq/git`、`@issueq/runtime`、`@issueq/cli`。
  - 配置 Vitest 测试基建（支持临时 Git 仓库夹具）与 `pnpm build` / `pnpm typecheck` / `pnpm lint`（`scripts/lint.mjs` 校验 ESM `.js` 扩展名、分层依赖边界与 Git 安全调用）。

- **统一契约层（`@issueq/protocol`）**
  - 定义核心领域枚举（`TaskStatus`、`AgentRunStatus`、`QARunStatus`、`AgentRole`、`DependencyStage`、`ReadPolicy`）、统一响应信封（`OkResponse` / `ErrResponse`）、错误码与 CLI 退出码映射、本地 JSON-RPC 2.0 帧。
  - 使用 Zod 定义 Phase 0 命令、事件、QA 报告与 CLI Adapter 配置的统一 Schema。

- **持久化、事件日志与状态机（`@issueq/core`）**
  - 实现 `better-sqlite3`（WAL 模式 + 外键约束）连接管理与顺序化 SQL Migration，落地 `events`、`tasks`、`task_dependencies`、`agent_runs`、`qa_runs`、`event_cursors` 表结构。
  - 实现原子事务 `EventStore`（支持 `idempotency_key` 去重与按 `seq` 命名游标增量读取）以及 `Task` / `AgentRun` / `QARun` 三套正交状态机守卫与 `IssueQService` 用例层。

- **Git Worktree 隔离管理（`@issueq/git`）**
  - 基于 `execFile("git", ...)` 实现无 shell 拼接的 Git 基础封装与 `WorktreeManager`（`.issueq/worktrees/<taskId>-<runId>` 创建、列举、清理与过期回收）。
  - 实现 Worktree Commit 捕获与 `refs/issueq/runs/<runId>` / `refs/issueq/tasks/<taskId>` Ref 锚定及清理工具。

- **后台 Supervisor 与 Agent Adapter 运行时（`@issueq/runtime`）**
  - 实现 Handle 推送模型 `AgentAdapter` / `AdapterRegistry` 与首批 3 个适配器：`MockAdapter`（测试用）、`ShellAdapter`（进程组隔离、日志落盘、超时/取消 `SIGTERM -> SIGKILL` 强杀）、`CliAgentAdapter`（配置化模板驱动本机 Coding Agent CLI 与结构化 QA 结论解析）。
  - 实现 `SupervisorDaemon` 与 `DaemonClient`：`.issueq/supervisor.lock` 单例锁、PID 存活检测、超长 Unix Socket 路径（>96B）回退 `<tmpdir>/issueq-<hash>.sock`、Worker 租约心跳与超时监控。
  - 打通跨实体状态联动与独立 QA Worktree 评审闭环，以及 Daemon 重启时的崩溃恢复（识别未终结 `AgentRun` / `QARun`、清理存活孤儿进程并安全回退卡住的任务状态）。

- **薄 CLI 与初版 Skills（`@issueq/cli` + `skills/`）**
  - 实现 `issueq` 命令集：`init`、`daemon start|stop|status|run`、`task create|list|get|update`、`run spawn|status|cancel|wait`、`qa submit|status|list`、`event read`，统一支持 `--json`（非 TTY 默认 JSON）、自动拉起后台 Daemon 及运行期写操作 RPC 路由。
  - 提供首批 3 份跨 Harness 工作指南：`skills/issueq-planner/SKILL.md`、`skills/issueq-worker/SKILL.md`、`skills/issueq-review/SKILL.md`。

### 验证与验收（DoD）

- 通过 5 组 Vitest 测试套件，覆盖状态机与 `EventStore` 单元测试、临时 Git 仓库 Worktree 集成测试、Supervisor 运行时测试、跨进程 CLI 端到端闭环测试（`init → task create → run spawn → 后台完成与 Commit 捕获 → qa submit → 状态与事件查询`），以及 `SIGKILL` 崩溃恢复与双 Daemon 互斥测试。

### 下一阶段规划

- **Milestone 1（Phase 1 — 乱序任务调度器）**：Task DAG 与环检测、Resource Scoreboard 并发配额与背压控制、确定性 Priority Calculator 与 `SchedulerLoop`、Completion Buffer 基础版（详见 `TODO.md`）。
