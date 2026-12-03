---
created: 2026-12-03
modified: 2026-12-03
tags:
  - type/article
  - topic/ai
  - topic/dev-tools
---
# 面向 Coding Agent 的异步乱序多 Agent 执行引擎

> 从 TODO-driven Workflow 到 Out-of-Order Task Scheduling，再到 Speculative Agent Execution。

> created: 2026-12-03
> modified: 2026-12-03
> 版本：v2.0 · 项目代号：IssueQ（暂定）
> 关键词：AI / Coding Agent / Multi-Agent / Workflow / Out-of-Order Execution / RCU / Speculative Execution

---

## 1. 核心构想

### 1.1 初始目标

将传统的单 Agent 开发模式升级为由多个具有独立上下文和生命周期的 Agent 协作完成的软件工程执行系统。

Main Agent 专注于需求分析、架构设计和主要 Coding；Review、CI、Bug Fix 等工作交给独立 Subagent 异步执行；通过程序化 Orchestrator 管理任务状态、Agent 调度、Git 隔离和代码集成。

核心思想：

**Agent 负责智能决策，程序负责确定性控制。**

### 1.2 架构目标的演进

最初的设计是一个异步多 Agent 开发流水线：

```mermaid
flowchart TD
    TODO["TODO"] --> MAIN["Main Agent Coding"]
    MAIN --> SNAP["代码快照 / Commit SHA"]
    SNAP --> QA{"Async QA"}
    QA -->|"PASS"| INT["Integration"]
    QA -->|"FAIL"| REPAIR["Repair"]
    REPAIR --> RQA["Re-QA"]
    RQA --> QA
```

随着设计深入，发现仅仅将任务委派给独立 Agent，并不能充分利用多个 Agent 的并行执行能力。

传统 Workflow 通常采用严格的依赖顺序：

```mermaid
flowchart LR
    A["Task A 完成"] --> B1["Task B 开始"]
    B1 --> B2["Task B 完成"]
    B2 --> C["Task C 开始"]
```

但实际上，Task B 可能只需要 Task A 的最终结果来完成实际执行，而其前期的代码阅读、架构分析、设计和规划完全可以提前开始。

因此，项目的目标进一步演进为：

**借鉴现代 CPU 的 Out-of-Order Execution（乱序执行），让多个 Agent 根据任务依赖、资源状态和当前可执行性动态发射任务，而不是按照 TODO 的创建顺序依次执行。**

进一步引入 RCU-inspired Snapshot、Speculative Preparation 和 Incremental Revalidation，让 Agent 可以在依赖尚未满足时提前完成可复用的认知工作。

最终目标：

构建一个面向 Coding Agent 的本地优先、跨 Harness、异步并行、乱序调度、推测执行、可恢复且具有确定性集成机制的工程执行引擎。

---

## 2. 核心架构思想：借鉴现代 CPU 的乱序执行

### 2.1 CPU 微架构映射

现代 CPU 不会机械地按照指令顺序执行所有指令。

当某条指令依赖的数据尚未准备好时，CPU 可以暂时跳过它，优先执行其他操作数已经就绪的指令。

在保持程序语义正确性的前提下，尽可能提高执行单元的利用率。

将这种思想映射到 Coding Agent：

| CPU 微架构 | IssueQ 对应模块 | 职责 |
| --- | --- | --- |
| Instruction Stream | Task Stream | 输入开发任务 |
| Instruction Decoder | Task Planner | 将目标拆解成结构化任务 |
| Dependency Graph | Task DAG | 管理任务依赖 |
| Register Renaming | Snapshot / Artifact Versioning | 隔离不同版本的输入输出 |
| Reservation Station | Issue Queue | 暂存可执行任务 |
| Instruction Scheduler | Task Scheduler | 动态选择发射任务 |
| Execution Units | Agent Workers | 执行 Coding、QA、Review 等工作 |
| Scoreboard | Resource / Dependency Checker | 检查依赖与资源状态 |
| Reorder Buffer | Completion Buffer | 保存乱序完成的结果 |
| Writeback | Result Publishing | 发布执行结果 |
| Retirement | Integration / Acceptance | 验证并正式接受结果 |
| Branch Prediction | Speculative Scheduling | 提前执行可能需要的任务 |

### 2.2 整体架构

```mermaid
flowchart TD
    MAIN["Main Coding Agent"] --> STREAM["Task Instruction Stream"]
    STREAM --> PLANNER["Task Planner"]
    PLANNER --> DAG["Dependency Graph"]
    DAG --> SCHED

    subgraph SCHED["Issue Scheduler"]
        direction LR
        DC["Dependency Checker"]
        RS["Resource Scoreboard"]
        PC["Priority Calculator"]
        SP["Speculative Planner"]
    end

    SCHED --> QUEUE["Issue Queue"]

    subgraph WORKERS["Agent Workers"]
        direction LR
        CODING["Coding Worker"]
        REVIEW["Review Worker"]
        TESTING["Testing Worker"]
    end

    QUEUE --> CODING
    QUEUE --> REVIEW
    QUEUE --> TESTING

    CODING --> BUF["Completion Buffer"]
    REVIEW --> BUF
    TESTING --> BUF

    BUF --> VALIDATOR["Result Validator"]
    VALIDATOR --> IQ["Integration Queue"]
    IQ --> COMMIT["Commit / Retire"]
    COMMIT --> UPDATE["Dependency Update"]
    UPDATE --> SCHED
```

### 2.3 动态任务发射

例如：

```text
Task A：实现数据库接口
Task B：编写前端页面
Task C：编写数据库接口测试
Task D：实现日志系统
Task E：实现前端与数据库的联调
```

依赖关系：

```mermaid
flowchart LR
    A["Task A<br/>实现数据库接口"] --> C["Task C<br/>编写数据库接口测试"]
    B["Task B<br/>编写前端页面"] --> E["Task E<br/>前端与数据库联调"]
    C --> E
    D["Task D<br/>实现日志系统"]
```

调度器应该识别：

- A、B、D 可以同时执行。
- C 必须等待 A 的相关结果。
- E 必须等待 B、C 的相关结果。

即使 A 执行缓慢，也不应该阻塞 B、D。

任务发射的依据应该是：

1. 依赖是否满足。
2. 是否允许推测性准备。
3. 当前是否有匹配能力的 Worker。
4. 资源是否足够。
5. 任务优先级与预估收益。
6. 执行该任务是否会产生过高的冲突或返工成本。

**目标不是最大化 Agent 数量，而是最大化有效并行度和整体有效吞吐量。**

---

## 3. Hazard Detection：任务依赖与资源冲突检测

这是乱序调度能够保证正确性的基础。

### 3.1 数据依赖

借鉴 CPU 的数据冒险概念。

| CPU Hazard | Coding Agent 对应问题 | 处理方式 |
| --- | --- | --- |
| RAW：Read After Write | Task B 需要读取 Task A 产生的接口 | 真实依赖，等待对应产物发布 |
| WAR：Write After Read | Task A 读取某版本时，Task B 准备覆盖对应资源 | 版本隔离，避免读取过程中被修改 |
| WAW：Write After Write | 两个 Task 修改同一个资源 | 独立输出版本、协调集成 |
| Structural Hazard | Agent、API、CI Runner 等资源不足 | 资源调度和 Backpressure |
| Control Hazard | 上游结果改变后续任务执行路径 | 条件依赖和重新规划 |

需要特别注意：

不是所有依赖都必须转化为任务级阻塞。

例如：

```text
Task A：修改认证接口
Task B：实现登录页面
```

Task B 可能需要 Task A 的最终 API Contract，但并不需要等待 Task A 完成所有代码工作。

因此需要区分：

- 认知准备依赖。
- 实际执行依赖。
- 代码集成依赖。

三者不应该被合并为同一个状态。

### 3.2 依赖关系与资源冲突分离

Task DAG 负责描述任务之间的逻辑依赖。

Resource Scoreboard 负责描述任务与实际执行资源之间的竞争。

例如：

```text
Task A：修改 user.py
Task B：修改 order.py
Task C：读取 user.py 和 order.py
```

A、B 可以在独立 Worktree 中执行。

C 需要对应版本的输入产物。

即使 A、B 修改不同文件，也可能产生接口层面的语义冲突，因此不能只依赖文件级 Diff。

后续可以引入：

- 文件级依赖。
- 符号级依赖。
- API Contract。
- 数据结构依赖。
- Acceptance Criteria 依赖。

---

## 4. RCU-inspired Snapshot：版本化上下文与读写隔离

### 4.1 核心想法

借鉴 Linux RCU（Read-Copy-Update）的思想：

- Reader 读取稳定的旧版本。
- Writer 基于旧版本创建新版本。
- Writer 发布新版本，不阻塞仍在使用旧版本的 Reader。
- Reader 在适当时机验证旧版本上的计算结果是否仍然有效。
- 不再被引用的旧版本可以回收。

映射到 Agent：

**Agent 在准备阶段读取一个不可变的代码和知识快照，其他 Agent 可以同时生成新快照，而不需要强制中断当前 Agent。**

示意：

```mermaid
flowchart TD
    V1["Snapshot V1"] --> RB["Reader B"]
    V1 --> WA["Writer A"]

    RB --> R1["Read / Analyze"]
    R1 --> R2["Prepare Plan"]
    R2 --> VAL{"Validation"}

    WA --> W1["Modify Code"]
    W1 --> V2["Snapshot V2"]
    V2 --> W2["Publish V2"]
    W2 --> VAL

    VAL -->|"VALID"| CONT["Continue"]
    VAL -->|"INVALID"| REF["Refresh / Replan"]
```

### 4.2 不直接复刻 Linux RCU

Agent 的执行时间可能达到数分钟甚至更久。

不能因为某个 Agent 仍在使用旧版本，就阻塞新版本的发布。

因此采用以下原则：

1. Snapshot 发布不等待所有 Reader。
2. Reader 持有明确的 Snapshot ID。
3. 新版本发布后，旧 Reader 可以继续完成已有的认知工作。
4. 后续 Action 必须经过版本验证。
5. 旧版本只有在没有任务引用时才允许回收。

> [!note] 这不是 Linux 内核 RCU 的复刻
> 这是一种借鉴 RCU 思想的应用层版本管理机制，而不是完整实现 Linux 内核 RCU。

### 4.3 Snapshot 数据模型

每个任务的 Preparation 应绑定明确的输入快照：

```json
{
  "task_id": "TASK-B",
  "snapshot_id": "SNAPSHOT-V1",
  "base_commit": "abc123",
  "read_set": [
    {
      "resource": "src/auth/api.ts",
      "version": "hash_001",
      "importance": "critical"
    },
    {
      "resource": "src/components/Button.tsx",
      "version": "hash_002",
      "importance": "low"
    },
    {
      "resource": "docs/design.md",
      "version": "hash_003",
      "importance": "medium"
    }
  ]
}
```

Read Set 记录任务实际使用过的资源及其版本。

Snapshot 不仅需要包含 Git Commit，还可以包含：

- API Contract 版本。
- 项目架构文档版本。
- 配置文件版本。
- 外部依赖版本。
- 其他 Task 生成的 Artifact 版本。

---

## 5. Read Policy：资源变化后的处理策略

### 5.1 问题

假设 Task B 在 Snapshot V1 上完成了 Preparation。

此时 Task A 发布了 Snapshot V2。

Task B 需要判断：

- 之前的读取是否仍然有效？
- 是否需要重新读取？
- 是否需要重新分析？
- 是否应该推迟读取某些资源？
- 哪些准备结果可以直接复用？

不应该对整个 Task 使用统一的失效策略，而应该逐项检查 Read Set 和相关认知产物。

### 5.2 三种读取策略

#### A. Eager Refresh：主动刷新

无论资源变化大小，都重新读取最新版本。

适用：

- 核心 API。
- 数据结构。
- 核心业务逻辑。
- 安全约束。
- 直接影响任务正确性的资源。

优点：可靠性高。

缺点：可能造成不必要的 Token 和分析成本。

#### B. Selective Invalidation：选择性失效

根据 Diff 和依赖关系分析哪些认知产物仍然有效。

例如：

```mermaid
flowchart TD
    A["Task A<br/>修改 auth/api.ts"] --> B["Task B<br/>Preparation 结果"]
    B --> B1["登录页面布局<br/>VALID"]
    B --> B2["按钮组件选择<br/>VALID"]
    B --> B3["API 请求参数<br/>INVALID"]
    B --> B4["错误处理逻辑<br/>INVALID"]
    B --> B5["页面动画方案<br/>VALID"]
```

只重新处理真正失效的部分。

这是长期最值得实现的策略。

> [!warning] Git Diff 不等于语义 Diff
> 一行 API 签名变化可能影响整个调用链；大量注释变化也可能完全不影响任务。

后续应结合：

- 文件和符号依赖。
- API Contract。
- 类型系统。
- Acceptance Criteria。
- Agent 实际读取和使用的资源。
- 上下游 Artifact 依赖。

#### C. Deferred Read：延迟读取

对于尚未稳定或尚未生成的资源，不必提前读取。

例如：

```text
Task A：设计数据库 Schema
Task B：实现 Repository 层
```

Task B 可以提前：

- 阅读项目 Repository 模式。
- 理解数据库访问框架。
- 分析错误处理规范。
- 规划代码组织。

但不需要提前读取尚未产生的最终 Schema。

等 Task A 完成后，再读取最新 Schema 并实现具体逻辑。

### 5.3 混合策略

三种策略不是互斥关系，同一任务可以针对不同资源混用，稳定资源甚至可以直接复用：

| 资源 | 策略 |
| --- | --- |
| 稳定的 UI 组件库 | 直接复用 |
| 可能变化的 API Contract | Selective Invalidation |
| 尚未产生的数据库 Schema | Deferred Read |
| 安全约束 | Eager Refresh |

### 5.4 期望成本模型

可以用简单的期望成本模型辅助决策：

$$
C_{\text{keep}} = P(\text{invalid}) \times C_{\text{rework}}
$$

$$
C_{\text{refresh}} = C_{\text{read}} + C_{\text{reanalyze}}
$$

当：

$$
C_{\text{keep}} > C_{\text{refresh}}
$$

优先重新读取和分析。

例如：

- 重新读取接口定义：20 秒。
- 重新分析接口：40 秒。
- 失效后的潜在返工：8 分钟。
- 根据变化情况估计失效概率：50%。

则：

$$
C_{\text{keep}} = 0.5 \times 480 = 240\ \text{s}
$$

$$
C_{\text{refresh}} = 60\ \text{s}
$$

此时刷新显然更划算。

实际模型还应该考虑 Token、API 费用、Agent 占用时间和错误风险。

安全、数据迁移、接口兼容性等强制约束不能被单纯的成本模型覆盖。

---

## 6. Speculative Agent Execution：推测性认知执行

### 6.1 核心思想

将 Agent 的工作拆分为 Preparation 和 Action 两个阶段。

即使任务的实际执行依赖尚未满足，也允许提前执行不会产生正式副作用的认知工作。

例如：

```text
Task A：实现用户认证
Task B：实现登录页面
```

Task B 不必等待 A 完成，可以提前：

- Read：读取项目结构和已有代码。
- Analyze：理解现有架构。
- Plan：制定实施方案。
- Design：设计页面结构。
- Estimate：估算工作量。
- Draft：生成可隔离保存的代码草稿。

但真正使用最终认证接口进行修改和集成，需要等待 Task A 的相关产物发布。

### 6.2 两阶段执行模型

#### Preparation 阶段

允许在依赖尚未满足时执行：

- Read。
- Analyze。
- Plan。
- Design。
- Estimate。
- Draft（可选）。

输出：

- Architecture Analysis。
- Implementation Plan。
- Read Set。
- Expected Inputs。
- Draft Artifacts。
- Acceptance Criteria。

#### Action 阶段

在依赖满足后执行：

- Validate。
- Refresh。
- Replan。
- Execute。
- Verify。

流程：

```mermaid
flowchart TD
    TC["Task Created"] --> PREP["Preparation"]
    PREP --> READ["Read"]
    PREP --> ANALYZE["Analyze"]
    PREP --> PLAN["Plan"]
    READ --> PA["Prepared Artifact"]
    ANALYZE --> PA
    PLAN --> PA
    PA --> DEP["Dependency Satisfied?"]
    DEP --> VAL{"Validation"}
    VAL -->|"VALID"| ACTION["Action"]
    VAL -->|"INVALID"| REPREP["Reprepare"]
    REPREP --> ACTION
    ACTION --> VERIFY["Verification"]
```

### 6.3 Preparation 不等于禁止代码修改

允许 Agent 在独立 Worktree 中提前生成：

- 代码草稿。
- 测试用例。
- 接口原型。
- 局部实现。

但这些产物必须被标记为 Speculative Artifact。

在依赖验证之前：

- 不允许进入正式集成。
- 不允许覆盖其他 Agent 的正式工作区。
- 不允许将未经验证的结果作为正式上游依赖。
- 不允许执行未经授权的不可逆操作。

### 6.4 任务状态扩展

原有状态机：

```mermaid
stateDiagram-v2
    [*] --> TODO
    TODO --> CODING
    CODING --> QA_PENDING
    QA_PENDING --> QA_FAILED: FAIL
    QA_PENDING --> QA_PASSED: PASS
    QA_FAILED --> REPAIRING
    REPAIRING --> QA_RECHECK
    QA_RECHECK --> QA_FAILED: FAIL
    QA_RECHECK --> QA_PASSED: PASS
    QA_PASSED --> INTEGRATED
    INTEGRATED --> DONE
    DONE --> [*]
```

扩展为：

```mermaid
stateDiagram-v2
    [*] --> BACKLOG
    BACKLOG --> READY
    READY --> PREPARING
    PREPARING --> PREPARED
    PREPARED --> WAITING_DEPENDENCY
    WAITING_DEPENDENCY --> VALIDATING
    VALIDATING --> ACTION_READY: VALID
    VALIDATING --> REPREPARING: INVALID
    REPREPARING --> PREPARED
    ACTION_READY --> EXECUTING
    EXECUTING --> QA_PENDING
    QA_PENDING --> QA_FAILED: FAIL
    QA_PENDING --> QA_PASSED: PASS
    QA_FAILED --> REPAIRING
    REPAIRING --> QA_PENDING: Re-QA
    QA_PASSED --> INTEGRATING
    INTEGRATING --> DONE
    DONE --> [*]
```

另外保留：

- BLOCKED
- CANCELLED
- SPECULATIVE_DISCARDED

Preparation、Action、QA 和 Agent Run 应有独立状态，不能只依赖单一 Task 状态字段。

---

## 7. Artifact Dependency Graph：认知产物级依赖

这是在 Task DAG 基础上的进一步扩展。

### 7.1 为什么需要

Task DAG 描述任务之间的依赖。

但同一个 Task 内部，不同准备结果依赖的资源也不一样。

例如：

```mermaid
flowchart TD
    T["TASK-B"] --> A1["Artifact 1<br/>Architecture Analysis"]
    T --> A2["Artifact 2<br/>API Integration Plan"]
    T --> A3["Artifact 3<br/>UI Component Plan"]
    T --> A4["Artifact 4<br/>Error Handling Strategy"]
    A1 --> S1["project_structure"]
    A2 --> S2["auth_api"]
    A3 --> S3["component_library"]
    A4 --> S4["error_contract"]
```

当 Task A 更新 auth_api：

只需要让 Artifact 2 进入待验证状态。

其他三个 Artifact 可以继续使用。

### 7.2 两层依赖图

```mermaid
flowchart TD
    TDAG["Task DAG"] --> TA["Task A"]
    TDAG --> TB["Task B"]
    TB --> ADAG["Artifact DAG"]
    ADAG --> AN["Analysis"] --> PS["Project Structure"]
    ADAG --> AP["API Plan"] --> AA["Auth API V1"]
    ADAG --> UP["UI Plan"] --> CL["Component Library V1"]
```

两层图各自解决不同问题：

- Task DAG：哪些任务可以开始。
- Artifact DAG：哪些认知结果可以复用。

结合起来，形成面向 Agent 认知产物的增量失效与重计算系统。

这是 IssueQ 最值得探索的差异化能力之一。

---

## 8. Agent Workers：异构执行单元

Agent 不应该成为任务的永久主人，而应该是执行单元。

```mermaid
flowchart TD
    EU["Execution Units"] --> CW["Coding Workers"]
    EU --> RW["Review Workers"]
    EU --> TW["Test Workers"]
    EU --> RPW["Repair Workers"]
    CW --> CODEX["Codex"]
    CW --> OC["OpenCode"]
    CW --> OH["Other Harness"]
```

Scheduler 负责：

- 当前有哪些 Ready Tasks？
- 哪些任务允许推测性准备？
- 哪些 Worker 可以执行？
- Worker 具备哪些能力？
- 当前资源是否足够？
- 应该优先发射哪些任务？

Agent Adapter 负责隐藏不同 Harness 的执行差异。

统一接口：

```typescript
interface AgentAdapter {
    spawn(request: AgentRequest): Promise<AgentRun>;
    getStatus(runId: string): Promise<AgentStatus>;
    getResult(runId: string): Promise<AgentResult>;
    cancel(runId: string): Promise<void>;
    resume(runId: string): Promise<AgentRun>;
}
```

一个 Agent Request 至少包含：

```typescript
interface AgentRequest {
    taskId: string;
    role: "main" | "qa" | "repair" | "integrator";
    workspace: string;
    baseCommit: string;
    instructions: string;
    timeout?: number;
}
```

不同 Harness 可以使用不同的原生 Agent、Subagent 和 CLI Session，但 Workflow Core 不应该依赖某一个 Harness 的内部实现。

---

## 9. Resource Management：资源管理与 Backpressure

不能无限制发射任务。

需要考虑：

- Coding Agent 并发数。
- QA Agent 并发数。
- API Rate Limit。
- Token Budget。
- 预计执行时间。
- 上下文窗口。
- Worktree 数量。
- 磁盘空间。
- CI Runner 数量。

例如：

```text
Coding Workers：最大并发 4
QA Workers：最大并发 3
Repair Workers：最大并发 2
```

调度器应该综合考虑：

$$
\text{Priority} = f(\text{Dependency}, \text{Capability}, \text{Resource}, \text{Cost}, \text{ExpectedBenefit}, \text{Risk})
$$

这里的函数不必在第一版实现得很复杂。

可以从确定性规则开始，逐渐引入统计数据和自适应调度。

> [!warning] 推测性准备也会挤占真实吞吐
> Speculative Preparation 同样消耗 Agent 和 Token 资源。如果所有 Worker 都在提前准备大量尚未解锁的任务，反而可能挤占真正可以立即执行的工作。

因此必须设置：

- 推测性任务数量上限。
- Preparation Token Budget。
- 推测性执行优先级折扣。
- 失效后的取消与回收机制。

---

## 10. Completion Buffer 与 Integration

### 10.1 乱序完成

任务的创建顺序、执行顺序、完成顺序、QA 顺序和集成顺序不必相同。

Completion Buffer 保存：

- Task ID。
- Run ID。
- 输入 Snapshot。
- 输出 Commit。
- Artifact 版本。
- QA 结果。
- 依赖状态。
- 完成时间。

### 10.2 不照搬 CPU 的全局顺序退休

CPU 通常通过 Reorder Buffer 按程序顺序退休，以保持架构状态的一致性。

但多 Agent 工程任务不应该机械地按照 TODO 创建顺序集成。

建议采用：

**依赖顺序退休，而不是全局顺序退休。**

例如：

```mermaid
flowchart TD
    A1["Task A"] --> A2["QA PASS"] --> A3["Integration A"] --> A4["DONE"]
    B1["Task B"] --> B2["QA PASS"] --> B3["Integration B"] --> B4["DONE"]
    C1["Task C"] --> C2["QA PASS"] --> C3["Integration C"] --> C4["DONE"]
```

相互独立的任务可以分别完成集成。

但存在共享代码或接口依赖时，需要协调集成顺序。

### 10.3 集成后的再次验证

QA PASS 不等于最终 DONE。

```mermaid
flowchart TD
    QP["QA PASS"] --> IQ["Integration Queue"]
    IQ --> CHK["检查目标分支<br/>变化"]
    CHK --> MC["生成 Merge Candidate"]
    MC --> CONF["检查冲突"]
    CONF --> VAL["合并候选验证"]
    VAL --> APPROVE["人工审批 / 自动批准策略"]
    APPROVE --> MERGE["Merge"]
    MERGE --> CI["最终 CI"]
    CI --> DONE["DONE"]
```

QA 验证的 Commit 和最终 Merge Result 可能不是同一个代码状态。

因此必须独立记录集成后的验证结果。

---

## 11. 持久化与故障恢复

### 11.1 三种状态机

建议拆分为：

**Task State**

管理任务整体生命周期。

**Agent Run State**

管理具体 Agent 执行生命周期：

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> STARTING
    STARTING --> RUNNING
    RUNNING --> COMPLETED
    RUNNING --> FAILED
    RUNNING --> CANCELLED
    RUNNING --> TIMEOUT
    COMPLETED --> [*]
    FAILED --> [*]
    CANCELLED --> [*]
    TIMEOUT --> [*]
```

**QA Run State**

管理验证生命周期：

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> RUNNING
    RUNNING --> PASSED
    RUNNING --> FAILED
    RUNNING --> INCONCLUSIVE
    RUNNING --> STALE
    PASSED --> [*]
    FAILED --> [*]
    INCONCLUSIVE --> [*]
    STALE --> [*]
```

一个 Task 可以经历多次 Coding、QA 和 Repair。

### 11.2 SQLite 与 Event Log

建议采用：

Append-only Event Log + SQLite 当前状态索引。

事件示例：

```text
TASK_CREATED
PREPARATION_STARTED
PREPARATION_COMPLETED
SNAPSHOT_PUBLISHED
DEPENDENCY_SATISFIED
PREPARATION_INVALIDATED
ACTION_STARTED
COMMIT_CREATED
QA_SCHEDULED
QA_FAILED
REPAIR_SCHEDULED
QA_PASSED
INTEGRATION_COMPLETED
TASK_COMPLETED
```

持久化内容：

- Task DAG。
- Agent Run。
- Snapshot 引用。
- Read Set。
- Artifact Dependency Graph。
- Event Log。
- QA 历史。
- Integration 历史。

还需要：

- Agent 心跳。
- 任务租约。
- 幂等操作。
- 重试限制。
- 超时控制。
- 事件消费游标。
- 崩溃恢复。

### 11.3 MCP Server 与 Supervisor 生命周期分离

MCP Server 不应该成为异步任务的唯一生命周期宿主。

推荐：

```mermaid
flowchart TD
    CA["Coding Agent"] --> MCP["MCP Server"]
    MCP --> WC["Workflow Core<br/>SQLite<br/>Scheduler<br/>Event Log"]
    WC --> SUP["Background Supervisor"]
    SUP --> MAIN["Main Worker"]
    SUP --> QA["QA Worker"]
    SUP --> REPAIR["Repair Worker"]
```

MCP 客户端退出或重新连接，不应导致后台执行系统丢失任务状态。

MCP 主要负责暴露控制接口，Supervisor 负责长期运行和恢复。

---

## 12. MCP + Skills + 程序的职责划分

采用混合架构：

| 机制 | 职责 |
| --- | --- |
| AGENTS.md | 项目规则、开发协议、权限约定 |
| Skills | Planning、Preparation、Review、Repair、Integration 等工作方法 |
| Hooks | 生命周期事件拦截和确定性检查 |
| Shell Scripts | Git、Lint、Test、CI 等操作 |
| Workflow Core | 任务状态、依赖、调度、版本管理 |
| Agent Runtime | Worker 生命周期和 Harness Adapter |
| MCP | 向不同 Harness 暴露统一能力 |
| SQLite | 持久化状态和事件 |

核心原则：

- 自然语言定义工作方法。
- LLM 负责理解需求、拆分任务和语义分析。
- 程序保证执行顺序和状态一致性。
- Snapshot 保证读取上下文的一致性。
- Read Set 和 Artifact Graph 管理认知结果的有效性。
- Agent 不应拥有不必要的 Git 集成权限。

### 12.1 MCP 初期接口

```text
workflow_init
task_create
task_list
task_get
task_update

task_prepare
task_validate
task_execute

run_spawn
run_status
run_cancel

snapshot_create
snapshot_get
artifact_list

qa_submit
event_read

integration_request
integration_approve
```

异步操作应尽快返回 Run ID，而不是阻塞等待 Agent 完成。

### 12.2 Skills 规划

```text
skills/
  ├── issueq-planner/
  │     └── SKILL.md
  │
  ├── issueq-preparation/
  │     └── SKILL.md
  │
  ├── issueq-worker/
  │     └── SKILL.md
  │
  ├── issueq-review/
  │     └── SKILL.md
  │
  ├── issueq-repair/
  │     └── SKILL.md
  │
  └── issueq-integrate/
        └── SKILL.md
```

其中 Preparation Skill 需要明确规定：

- 如何识别可提前完成的工作。
- 如何声明 Read Set。
- 如何记录输入 Snapshot。
- 如何区分确定性依赖和推测性依赖。
- 如何输出可复用的 Preparation Artifact。
- 如何标记尚未验证的假设。

---

## 13. 推荐工程结构

```text
issueq/
│
├── packages/
│   │
│   ├── core/
│   │   ├── domain/
│   │   │   ├── task
│   │   │   ├── dependency
│   │   │   ├── artifact
│   │   │   ├── snapshot
│   │   │   └── event
│   │   │
│   │   ├── scheduler/
│   │   │   ├── issue-queue
│   │   │   ├── dependency-checker
│   │   │   ├── resource-scoreboard
│   │   │   └── priority-calculator
│   │   │
│   │   ├── speculative/
│   │   │   ├── preparation
│   │   │   ├── read-set
│   │   │   ├── invalidation
│   │   │   └── revalidation
│   │   │
│   │   ├── state-machine/
│   │   ├── event-store/
│   │   └── persistence/
│   │
│   ├── runtime/
│   │   ├── supervisor/
│   │   ├── agent-manager/
│   │   ├── adapters/
│   │   └── recovery/
│   │
│   ├── git/
│   │   ├── snapshot/
│   │   ├── worktree/
│   │   └── integration/
│   │
│   ├── qa/
│   │   ├── reviewer/
│   │   ├── ci-runner/
│   │   └── repair/
│   │
│   ├── mcp/
│   │   └── server/
│   │
│   └── cli/
│
├── skills/
├── schemas/
├── tests/
├── README.md
└── package.json
```

推荐技术栈：

- TypeScript：核心逻辑、调度器和 MCP。
- SQLite：任务、事件和版本引用持久化。
- Git Worktree：执行环境隔离。
- Shell Scripts：确定性 CI 操作。
- MCP：跨 Harness 工具接口。
- Agent Skills：跨 Harness 工作方法封装。

---

## 14. 分阶段实施计划

### 14.1 Phase 0：基础设施与最小执行闭环

实现：

- MCP Server。
- CLI。
- SQLite。
- Task State Machine。
- Agent Adapter。
- Background Supervisor。
- 基础 Git Worktree 管理。

验收：

Main Agent 可以提交一个任务，启动独立 QA Agent；即使 Main Agent 的对话退出，后台任务仍然可以继续。

### 14.2 Phase 1：乱序任务调度

实现：

- Task DAG。
- Dependency Checker。
- Issue Queue。
- Resource Scoreboard。
- Worker Pool。
- Completion Buffer。

验收：

多个独立 Task 可以按照依赖和资源条件动态发射，而不是按照创建顺序执行。

### 14.3 Phase 2：Preparation / Action 两阶段执行

实现：

- Preparation State。
- Action State。
- Snapshot。
- Read Set。
- Deferred Read。
- 基础版本验证。

验收：

Task B 可以在 Task A 未完成时提前分析和规划，依赖满足后再验证并执行。

### 14.4 Phase 3：选择性失效与增量重计算

实现：

- Git Diff。
- Resource Dependency。
- Artifact Dependency Graph。
- Selective Invalidation。
- Reprepare。

验收：

上游资源变化后，只重新处理真正失效的认知产物。

### 14.5 Phase 4：Repair 与 QA 自动闭环

实现：

- QA Agent。
- Repair Agent。
- 独立 Worktree。
- 自动 Re-QA。
- 重试和异常恢复。

验收：

QA 失败能够自动触发修复，修复完成后自动重新验证。

### 14.6 Phase 5：Integration 与完整工程交付

实现：

- Integration Queue。
- Integrator。
- Commit SHA 校验。
- Merge Candidate。
- 最终 CI。
- 人工审批。

验收：

多个乱序完成的任务可以安全集成，并保留完整的执行证据。

### 14.7 Phase 6：推测执行优化

实现：

- Speculative Scheduling。
- 预计返工成本模型。
- Preparation Budget。
- 自适应调度。
- 预测性任务取消和回收。

验收：

在保证正确性的前提下，推测性准备能够显著减少整体开发墙钟时间。

---

## 15. 性能评估与实验

不能只凭感觉认为乱序执行更快。

建议建立四组对照实验（Baseline + 三种推测策略）：

| 模式 | 执行方式 |
| --- | --- |
| Baseline | 传统严格依赖调度 |
| Speculative Eager | 提前 Preparation，依赖满足后全量 Refresh |
| Speculative Selective | 提前 Preparation，Read Set + 选择性失效 |
| Speculative Deferred | 提前准备稳定信息，关键资源延迟读取 |

重点测量：

1. 总体开发墙钟时间。
2. Agent 有效工作时间。
3. Agent 等待时间。
4. Preparation Token 消耗。
5. 重复读取 Token 消耗。
6. Reprepare 次数。
7. Speculative Artifact 失效率。
8. 代码返工量。
9. 最终集成失败率。
10. 单位有效交付结果的成本。

尤其需要观察：

**推测性准备带来的并行收益，是否大于额外的认知成本和返工成本。**

如果 Preparation 的失效率过高，说明任务拆分、Read Policy 或依赖声明存在问题。

---

## 16. 当前尚未解决的问题

以下问题需要在原型验证中逐步明确，不应在第一版就强行设计出复杂答案。

### 16.1 语义 Diff

Git Diff 只能提供文本变化。

如何识别变化是否真正影响 Agent 已经形成的认知结论？

可能的方向：

- 符号级依赖。
- 类型和接口分析。
- AST。
- LSP。
- API Contract。
- LLM 辅助影响分析。

### 16.2 Preparation 的粒度

一个 Agent 的 Preparation 应该是一个完整阶段，还是多个独立的认知产物？

倾向于后者，但需要考虑拆分和调度的成本。

### 16.3 推测性执行的边界

哪些代码修改可以提前进行？

如何区分 Draft 和正式 Action？

如何避免推测性结果污染其他任务的上下文？

### 16.4 Planner 的职责边界

Planner 使用 LLM 生成 Task DAG 和 Artifact DAG。

但 Scheduler 应该使用确定性逻辑完成实际调度。

如何保证 Planner 对依赖关系的声明足够完整？

### 16.5 Snapshot 的粒度

仅仅使用 Git Commit 是否足够？

是否需要额外管理：

- 配置版本。
- API Contract。
- 外部文档。
- 依赖包版本。
- 运行环境。

### 16.6 推测性任务的取消

如果上游任务的结果使下游任务完全失去意义，如何及时停止 Preparation？

需要区分：

- 可以继续复用的工作。
- 应该重新准备的工作。
- 应该直接废弃的工作。

### 16.7 人工介入

架构变更、接口冲突、安全约束和不可逆操作，仍然需要明确的人工审批边界。

不能为了追求吞吐量而让系统自动执行所有决策。

---

## 17. 最重要的架构思想

最初的 Coding Agent：

```mermaid
flowchart LR
    THINK["Thinking"] --> CODE["Coding"]
    CODE --> TEST["Testing"]
    TEST --> FIX["Fixing"]
```

第一阶段的异步多 Agent：

```mermaid
flowchart TD
    O["Orchestrator"] --> MAIN["Main<br/>Coding"]
    O --> QA["QA<br/>Review"]
    O --> REPAIR["Repair<br/>Bug Fix"]
    MAIN --> INT["Integrator"]
    QA --> INT
    REPAIR --> INT
    INT --> GIT["Git History"]
```

进一步演进后的乱序执行：

```mermaid
flowchart TD
    TIS["Task Instruction Stream"] --> DG["Dependency Graph"]
    DG --> IS["Issue Scheduler"]
    IS --> SP["Speculative Preparation"]
    IS --> RA["Ready Actions"]
    SP --> AW["Agent Workers"]
    RA --> AW
    AW --> CB["Completion Buffer"]
    CB --> VV["Version Validation"]
    VV --> REUSE["Reusable"]
    VV --> RECOMP["Recompute"]
    REUSE --> INT["Integration"]
    RECOMP --> INT
    INT --> GH["Git History"]
```

传统 Workflow 调度的是任务。

而新的系统进一步调度 Agent 的认知工作：

- 哪些知识现在就值得获取？
- 哪些分析现在就值得进行？
- 哪些规划可以提前完成？
- 哪些结论依赖尚未稳定的信息？
- 哪些认知结果可以复用？
- 哪些认知结果必须重新计算？

因此，项目的核心不只是 Multi-Agent Scheduler，而是：

**一个面向异步、长耗时、异构 AI Agent 的乱序执行与认知调度引擎。**

Agent 负责智能决策，Scheduler 负责确定性调度，Snapshot 负责上下文一致性，Artifact Graph 负责认知结果的增量失效与复用，Integrator 负责最终工程正确性。

最终目标：

**让 Agent 在等待依赖的同时仍然能够持续工作，让独立任务尽可能并行，让失效的认知只付出最小的重新计算成本。**
