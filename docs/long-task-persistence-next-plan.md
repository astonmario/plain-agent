# 长任务持久化：下一阶段计划

## 0. 计划结论

**计划日期：2026-10-17**

`docs/long-task-persistence-code-plan.md` 定义的第一阶段已经完成，当前工作区还进一步完成了 P1/P2 的恢复语义增强：

- 任务、任务事件、租约和失败重试已经持久化；
- `blocked`、任务树恢复和 stale worker 防护已经存在；
- task-scoped transcript、checkpoint、`runTurn()` / `resume()` 已接入；
- 只读工具可以安全重放，未知副作用工具会进入 `blocked`；
- Desktop 已使用 `TaskOrchestrator`，CLI/交互式 `submit()` 保持兼容。

下一阶段不再扩展 ReAct 循环本身，而是把“**可以恢复执行**”推进到“**可以安全等待、验证并完成**”：

```text
当前：
  task -> durable turn -> checkpoint -> resume

下一阶段：
  task -> wait external/user -> wakeup -> verify evidence -> completed
```

推荐顺序：

1. 验证证据闭环；
2. 后台进程的持久化观察和重启恢复；
3. 用户审批/问题的持久化恢复；
4. 统一事件唤醒；
5. 最后再接入 Server API、任务 UI、Cron/Heartbeat。

核心原则：

> `completed` 只能由验证结果驱动；等待外部条件的任务必须释放租约；无法证明安全恢复时进入 `blocked`，不能静默重跑。

## 1. 当前状态与缺口

### 1.1 已有能力

| 能力 | 当前实现 | 下一阶段处理 |
|---|---|---|
| 任务状态、事件、租约 | `domain/src/tasks/` | 复用并补充 owner/attempt guard |
| checkpoint/resume | `PlainAgent.runTurn()` / `resume()` | 复用，增加 wait 状态 |
| Task transcript | `SessionStorage` 的 `taskId` 维度 | 复用 |
| 子 Agent 任务记录 | `SubagentRuntime` + `TaskStore` | 复用，先不扩展复杂 DAG |
| 后台任务结果持久化 | `SQLiteStorage.jobs` | 与进程运行记录分层，不破坏兼容 |
| Desktop 任务执行 | `TaskOrchestrator` | 增加等待和验证事件 |
| Server SSE | `AgentManager` 内存事件历史 | 后续改为订阅 TaskStore 事件 |

### 1.2 需要补齐的真实缺口

1. `TaskOrchestrator.execute()` 在 Agent 返回完成后直接完成任务，没有经过 `verifying` 和验证证据。
2. `JobRegistry` 的运行态主要存在于内存 `Map` 中；目前只持久化了已结束结果，无法在重启后可靠判断一个仍在运行的进程。
3. `TaskOrchestrator.recover()` 遇到 `waiting_process` 或 `waiting_child` 时会阻塞任务，而不是建立可恢复的外部等待。
4. `permissionMode: 'ask'` 当前通过返回 `false` 拒绝工具，没有持久化审批请求；`ask_question` 的 pending 交互也只存在进程内。
5. Server 的 `AgentManager` 仍然是会话级内存队列，没有任务资源、任务查询和跨重启恢复入口。

## 2. 阶段目标

### 2.1 P3-A：验证闭环

将任务完成流程改为：

```text
agent turn finished
  -> verifying
  -> verification-started
  -> run checks / inspect artifacts
  -> verification-completed
  -> completed
```

模型输出只能表示 Agent 认为工作完成，不能直接把任务标记为 `completed`。

建议新增领域类型：

```ts
type VerificationStatus = 'passed' | 'failed' | 'skipped';

interface VerificationResult {
  status: VerificationStatus;
  checks: Array<{
    name: string;
    command?: string;
    exitCode?: number;
    outputRef?: string;
    summary: string;
  }>;
  changedFiles: string[];
  diffHash?: string;
  startedAt: number;
  finishedAt: number;
}
```

建议新增 `task_verifications` 表，保存每次 attempt 的验证结果：

```sql
CREATE TABLE task_verifications (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  checks_json TEXT NOT NULL,
  changed_files_json TEXT NOT NULL,
  diff_hash TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX idx_task_verifications_task
  ON task_verifications(task_id, attempt, started_at);
```

实现边界：

- `TaskStore` 增加验证记录和带 attempt/lease guard 的状态更新；
- `TaskOrchestrator` 在 Agent turn 完成后进入 `verifying`；
- 验证期间继续续租，验证超时按失败处理；
- 验证通过后才写入 `task-completed`；
- 验证失败回到 `running` 或进入 `failed`，由策略决定是否重试；
- 验证证据必须可查询，不能只存在日志。

第一版验证器只支持显式注册的检查器：

- 测试命令；
- 类型检查/构建命令；
- 工作区 diff 检查；
- 文件或 artifact 存在性检查。

暂不让模型自由生成任意验证命令并绕过工具权限。

### 2.2 P3-B：后台进程持久化观察与恢复

第一版不承诺跨重启重新接管 stdout/stderr 流，而是先实现**可证明的进程观察**：

```text
launch
  -> persist process metadata
  -> running / waiting_process
  -> process exits and writes terminal record
  -> persist result
  -> wake task
```

建议新增 `task_processes` 表，而不是把运行态硬塞进已有 `jobs` 表：

```sql
CREATE TABLE task_processes (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  call_id TEXT NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  pid INTEGER,
  log_path TEXT,
  status TEXT NOT NULL,
  exit_code INTEGER,
  output_tail TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  last_observed_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_task_process_call
  ON task_processes(task_id, attempt, call_id);
```

状态建议：

```text
starting -> running -> completed
                    -> failed
                    -> unknown
starting/running -> cancelled
```

实现要求：

1. `JobRegistry.launch()` 在 spawn 前后通过持久化适配器写入 process record。
2. 进程结束时先写 terminal record，再发 `process-completed` 事件。
3. 日志继续使用现有文件机制；数据库保存 log path、尾部输出和状态。
4. 重启时按 `pid + startedAt + command/cwd fingerprint` 观察进程，避免 PID 复用误认。
5. 进程仍存活：任务保持 `waiting_process`，释放 Agent lease，等待轮询或进程事件。
6. 进程已经结束且有 terminal record：恢复结果并唤醒任务。
7. 进程不存在且没有可信 terminal record：任务进入 `blocked`，不得直接重启命令。
8. `kill`、取消和重复完成必须使用 `taskId + attempt + callId` 幂等保护。

这一步的明确边界是：

- 支持重启后判断“仍在运行 / 已完成 / 状态未知”；
- 不保证跨平台 attach 到已存在进程的实时 stdout；
- 不承诺副作用命令 exactly-once；
- 状态未知时宁可 `blocked`，也不自动重复执行。

### 2.3 P3-C：用户审批与问题持久化

统一两类需要人类输入的场景：

- 危险工具的 permission approval；
- `ask_question` 的业务问题。

建议新增 `task_approvals` 表：

```sql
CREATE TABLE task_approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tool TEXT,
  args_json TEXT,
  questions_json TEXT,
  status TEXT NOT NULL,
  answer_json TEXT,
  decided_by TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  expires_at INTEGER,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX idx_task_approvals_pending
  ON task_approvals(task_id, status, created_at);
```

交互流程：

```text
tool/question needs user
  -> persist approval pending
  -> task = waiting_user
  -> release lease
  -> emit approval-required
  -> user approves/rejects/answers
  -> persist decision
  -> enqueue wakeup
  -> resume from checkpoint
```

实现要求：

- `waiting_user` 必须保存 approval ID、问题内容和恢复所需的 tool call 信息；
- UI 重启后能重新查询 pending approval，不依赖进程内 `Map`；
- 同一个 approval 只能决策一次；
- stale worker 不能消费新 attempt 的 approval；
- rejection、过期和取消都要产生明确事件；
- 对副作用工具的审批恢复不能重新生成新的 tool call ID；
- `permissionCheck` 不再只返回 boolean，内部需要区分 `allow / wait / deny`。

### 2.4 P3-D：统一事件唤醒器

当 P3-A 至 P3-C 的状态和事件稳定后，增加轻量级单机 wakeup coordinator：

```text
task event / timer
  -> materialize wakeup
  -> claim task if eligible
  -> resume checkpoint
  -> renew lease
  -> append result
```

第一版只支持以下原因：

```ts
type WakeupReason =
  | 'manual'
  | 'child_completed'
  | 'process_completed'
  | 'approval_granted'
  | 'approval_rejected'
  | 'lease_expired';
```

要求：

- 唤醒请求持久化或可由状态重建；
- 同一个 `(taskId, reason, sourceId, attempt)` 幂等；
- 优先处理用户显式决策，其次是子任务/进程完成，再处理租约恢复；
- 任务不满足恢复条件时保持等待，不消耗重试次数；
- 唤醒器不直接执行 Agent，只调用 `TaskOrchestrator.resume()`。

## 3. 实施顺序

```text
Step 0  固化 TaskStore 扩展契约
   |
   +--> Step 1  VerificationRunner + verifying 状态闭环
   |
   +--> Step 2  DurableProcessRegistry + waiting_process 恢复
   |
   +--> Step 3  ApprovalStore + waiting_user 恢复
              |
              +--> Step 4  WakeupCoordinator
                            |
                            +--> Step 5  Desktop/Server 任务 API
                                          |
                                          +--> Step 6  Cron/Heartbeat
```

### Step 0：先固定公共契约

涉及模块：

- `domain/src/tasks/types.ts`
- `domain/src/tasks/store.ts`
- `domain/src/tasks/sqlite.ts`
- `domain/src/tasks/memory.ts`
- `domain/src/tasks/transitions.ts`

内容：

- 增加 verification/process/approval/wakeup 的类型和接口；
- 所有外部等待记录包含 `taskId + attempt + leaseOwner/callId`；
- 增加带 owner guard 的 `transitionOwned()` 或等价 API；
- 明确 `waiting_*` 状态释放 lease 的规则；
- 为 SQLite migration 增加旧数据库兼容测试。

验收：

- Memory/SQLite 行为一致；
- stale attempt 无法推进状态；
- 事务失败不会留下孤立指针或事件。

### Step 1：验证闭环

涉及模块：

- `domain/src/tasks/`
- `domain/src/tasks/orchestrator.ts`
- 新增 `domain/src/tasks/verification.ts`
- 新增 `domain/test/test-task-verification.ts`

验收：

1. Agent 返回结果后任务先进入 `verifying`。
2. 验证通过后才进入 `completed`。
3. 测试失败时保留完整证据，并回到 `running` 或 `failed`。
4. 验证器崩溃后能从 `verifying` 恢复，不重复执行已完成检查。
5. stale worker 不能覆盖新 attempt 的验证结果。

### Step 2：后台进程恢复

涉及模块：

- `domain/src/tools/jobs.ts`
- `domain/src/storage/sqlite.ts`
- `domain/src/tasks/`
- `domain/src/tasks/orchestrator.ts`
- `domain/test/test-job-persistence.ts`
- 新增 `domain/test/test-task-process-recovery.ts`

验收：

1. spawn 前已经有可查询的 process record。
2. 进程完成后数据库和日志都可读取。
3. worker 重启后，仍运行进程进入 `waiting_process`，不重复启动。
4. 已结束进程的结果只被回注一次。
5. PID 复用或状态不明时进入 `blocked`。
6. 取消、超时、kill 和进程自然退出的事件可区分。

### Step 3：审批和问题恢复

涉及模块：

- `domain/src/agent.ts`
- `domain/src/loop.ts`
- `domain/src/tools/ask.ts`
- `domain/src/interactions.ts`
- `domain/src/tasks/`
- `domain/test/test-task-approval.ts`

验收：

1. ask 模式下危险工具产生持久化 approval，而不是静默返回 false。
2. 进程重启后 pending approval 仍能显示。
3. 用户决策后任务只恢复一次。
4. approval 超时、拒绝、取消和 stale answer 都有明确结果。
5. `ask_question` 恢复后不会重复发送原始 prompt 或生成第二个问题。

### Step 4：统一唤醒器

涉及模块：

- `domain/src/tasks/orchestrator.ts`
- 新增 `domain/src/tasks/wakeup.ts`
- `domain/test/test-task-wakeup.ts`

验收：

1. child/process/approval 事件都能唤醒对应父任务。
2. 重复事件不会重复 claim 或重复 resume。
3. 唤醒期间租约失效时，旧 worker 无法提交结果。
4. 服务重启后可以从持久化等待状态重建待唤醒任务。

### Step 5：入口适配

只在 Step 0-4 稳定后进行：

- Desktop：任务列表、任务详情、事件时间线、pending approval；
- Server：任务创建、查询、取消、恢复、审批决策和 SSE 任务事件；
- CLI：`task list/status/resume/cancel`，保持交互式 `submit()` 不变。

Server 端不再复制一套任务状态机。`AgentManager` 只负责会话和 SSE 连接，任务状态以共享 `TaskStore` 为准。

### Step 6：Cron/Heartbeat

这是下一轮产品能力，不属于本阶段核心可靠性闭环：

- Cron 保存 schedule、next run 和去重 key；
- Heartbeat 只在存在可处理事件时调用模型；
- 调度触发统一创建任务，不直接调用 `PlainAgent.submit()`；
- 通知通过 task event subscriber 实现。

## 4. 数据流与状态机

### 4.1 任务主流程

```text
queued
  -> running
  -> waiting_process ---- process_completed ----+
  -> waiting_user   ---- approval_decided -----+--> running
  -> waiting_child  ---- child_completed ------+
  -> paused
  -> verifying
       -> completed
       -> running
       -> failed

running / verifying / waiting_*
  -> cancelled
  -> blocked
```

规则：

- `waiting_*` 不持有 worker lease；
- `running` 和 `verifying` 必须持有有效 lease；
- `blocked` 只能由显式恢复、人工处理或安全条件确认后转回 `queued/running`；
- `completed` 必须存在验证记录，除非任务策略明确声明 `verification=skipped`；
- 所有状态推进都必须检查 `attempt` 和 `leaseOwner`。

### 4.2 完成语义

```text
Agent says "done"
  -> store agent result
  -> transition running -> verifying
  -> run deterministic checks
  -> persist VerificationResult
  -> if passed: verifying -> completed
  -> if failed: verifying -> running/failed
```

### 4.3 外部等待语义

```text
before side effect:
  persist intent + callId + attempt
  spawn / request approval
  persist running or pending

after restart:
  inspect durable record
  known completed -> replay result
  known running -> wait and observe
  unknown outcome -> blocked
```

## 5. 测试矩阵

| 场景 | 必须验证的结果 |
|---|---|
| Agent 声称完成但检查失败 | 不进入 `completed` |
| 验证器中途崩溃 | 从 `verifying` 恢复，不丢证据 |
| 进程启动前 worker 崩溃 | 不产生重复进程，任务可重试 |
| 进程运行中 worker 崩溃 | 新 worker 观察原进程，不重启 |
| 进程结果未知 | 进入 `blocked`，显示人工处理原因 |
| 进程自然退出和 kill | 状态、exit code、事件可区分 |
| approval pending 时重启 | approval 仍可查询和回答 |
| approval 重复回答 | 只有一次生效 |
| approval 对应旧 attempt | 被拒绝，不影响新 attempt |
| child/process/approval 重复事件 | 只触发一次 resume |
| 两个 worker 争抢恢复 | 只有一个 attempt 能提交 |
| SQLite 迁移 | 旧数据库可打开，旧会话消息不受影响 |
| Memory/SQLite | 公开 API 和状态结果一致 |
| Server 重挂 SSE | 从持久化事件游标继续，不丢不重 |

每个新故障路径都要同时检查：

1. 是否有测试；
2. 是否有错误处理；
3. 用户是否看到明确状态，而不是静默卡住。

任何“没有测试、没有错误处理、用户又看不到”的路径都视为阻塞发布的缺口。

## 6. 可观测性与运维指标

新增事件至少包括：

```text
verification-started
verification-completed
verification-failed
process-started
process-observed
process-completed
process-unknown
approval-required
approval-decided
task-wakeup-enqueued
task-wakeup-deduplicated
```

建议记录：

- task/attempt/callId；
- workerId；
- 状态转换耗时；
- 验证命令耗时和 exit code；
- 外部进程 PID 与日志路径；
- waiting 时长；
- blocked 原因；
- resume 次数和重复事件数量。

首批指标：

- `verification_precision`；
- `resume_success_rate`；
- `duplicate_process_rate`；
- `unknown_process_rate`；
- `approval_recovery_rate`；
- `mean_time_to_recovery`；
- `blocked_task_rate`。

## 7. 非目标

本阶段明确不实现：

- Cron、Heartbeat 和复杂调度表达式；
- 分布式 worker、Redis/PostgreSQL、多租户配额；
- 跨平台进程 stdout 实时 attach；
- side effect exactly-once；
- 自动猜测未知进程结果；
- 复杂 DAG、条件分支和聚合策略；
- 多渠道通知；
- 让模型绕过权限策略自行验证；
- 完全替换 Server 当前会话 SSE 架构。

理由是这些能力都依赖本阶段稳定的等待、验证、审批和唤醒语义；提前实现会把不一致的状态机复制到多个入口。

## 8. 复用现有代码

- 复用 `TaskStore`、`SQLiteTaskStore`、`MemoryTaskStore` 的状态、事件、checkpoint 和 attempt guard。
- 复用 `TaskOrchestrator` 的 claim、lease renewal、recovery 和 `resume()`。
- 复用 `JobRegistry` 的 spawn、日志文件、输出截断和 kill 能力，只增加持久化观察适配器。
- 复用 `SQLiteStorage.jobs` 作为已完成后台结果的兼容回注记录；新的进程生命周期写入 `task_processes`。
- 复用 Desktop 现有 `AgentService` 的 TaskStore 初始化和恢复入口。
- 保留 CLI/Desktop 交互式 `submit()` 行为，不把新的任务 API 强行塞进短交互路径。
- Server 后续订阅 TaskStore 事件，不重新实现任务状态机。

## 9. 并行开发建议

核心代码会共享 `domain/src/tasks/` 和 `TaskOrchestrator`，因此主实现应顺序推进：

```text
Lane A: Step 0 -> Step 1 -> Step 4
Lane B: Step 2
Lane C: Step 3
Lane D: 测试夹具、文档和故障注入
Lane E: Step 5（等待 Step 4）
```

依赖关系：

| 工作流 | 触及模块 | 依赖 |
|---|---|---|
| 公共 TaskStore 契约 | `domain/src/tasks/` | 无 |
| 验证闭环 | `domain/src/tasks/`, orchestrator | 公共契约 |
| 进程恢复 | `domain/src/tools/`, storage, tasks | 公共契约 |
| 审批恢复 | agent, loop, ask, interactions, tasks | 公共契约 |
| 唤醒器 | tasks, orchestrator | 验证/进程/审批事件契约 |
| Desktop/Server API | desktop, server, domain | 唤醒器稳定 |
| 测试与故障注入 | domain/test, test utilities | 可与单个实现步骤并行 |

并行冲突提示：

- Lane B、Lane C 都会修改 `domain/src/tasks/`，如果使用独立 worktree，建议先合并 Step 0，再分别开发，最后顺序合并 orchestrator 改动。
- Step 5 不应与核心状态机同时开发，否则 API 很容易固化错误的等待语义。

## 10. 完成定义

下一阶段只有满足以下条件才算完成：

- [x] `completed` 只由验证结果驱动；
- [x] 验证结果、失败原因和 artifact 引用可查询；
- [x] `waiting_process` 能区分运行中、已完成和未知；
- [x] 未知副作用结果默认进入 `blocked`；
- [x] pending approval 可跨重启恢复；
- [x] waiting 状态释放 lease，唤醒时重新 claim；
- [x] child/process/approval wakeup 幂等；（2026-12-01 补 child_completed）
- [x] stale worker 无法覆盖新 attempt；
- [x] Desktop/CLI 仍保持现有交互式兼容；
- [x] SQLite/Memory、正常路径和崩溃恢复测试全部通过；
- [ ] **Server API 只在共享 TaskStore 之上提供适配，不复制状态机。—— 未做（延期）**

> **状态（2026-12-01）：10/11 完成。** 唯一未完成的 #11（Server 任务 API）已明确延期，
> 不阻塞本阶段收口；范围、影响和触发条件见 §17。

## 11. 建议的第一批 coding 任务

建议下一次 coding 只做 **Step 0 + Step 1**，控制变更面：

1. 增加 `VerificationResult`、verification store 和 SQLite migration；
2. 增加带 attempt/lease guard 的 `verifying` 状态推进；
3. 将 `TaskOrchestrator` 的完成路径改为 `running -> verifying -> completed`；
4. 实现最小验证器：测试命令、diff 检查和 artifact 存在性；
5. 增加成功、失败、验证器崩溃、stale worker 四组测试；
6. 运行现有 domain/CLI/Desktop/Server typecheck 和任务测试。

这样可以先把“任务完成是否可信”固定下来，再进入 OS 进程恢复这一块风险更高的工作。

> **2026-10-18 更新：Step 0 + Step 1 已完成。** 计划文档 `docs/long-task-verification-plan.md`，coding 文档 `docs/long-task-verification-code-plan.md`。`verifying` 已具备租约续期、崩溃恢复（不重跑 Agent turn）、逐检查证据落库和 store 级完成守卫；CLI `--verify` 与 Desktop `settings.verification` 已接线。下一阶段为 P3-B（后台进程持久化观察）。

---

## 12. P3-B 实施状态（2026-12-01）

Step 2（后台进程持久化观察 + `waiting_process` 恢复）已落地并通过回归。

### 12.1 已落地

| 能力 | 位置 |
|---|---|
| 进程生命周期模型、指纹、观察判定 | `domain/src/tasks/processes.ts` |
| `task_processes` 表（唯一索引 `(task_id, attempt, call_id)`）、增量建表兼容旧库 | `domain/src/tasks/sqlite.ts` |
| Memory 实现的等价行为 | `domain/src/tasks/memory.ts` |
| Store 契约：`createProcess` / `markProcessRunning` / `finishProcess` / `touchProcess` / `getProcess` / `getProcessByCall` / `listProcesses` / `listOpenProcesses` / `listUnconsumedProcesses` / `parkAttempt` / `wakeProcessWait` | `domain/src/tasks/store.ts` |
| 落库适配器：`intent -> running -> settled`，终态幂等 | `domain/src/tasks/process-tracker.ts` |
| `JobRegistry.launch` 改为 async：**先落库再 spawn**，退出后写 terminal record 再通知 `onSettled` | `domain/src/tools/jobs.ts` |
| bash 工具把 `taskId + toolCallId` 传给注册表 | `domain/src/tools/bash.ts` |
| Agent 在存在 TaskStore 时注入 `DurableProcessTracker` | `domain/src/agent.ts` |
| `parkAttempt` / `wakeProcessWait` / `observeWaitingProcesses` / 进程结果注入 | `domain/src/tasks/orchestrator.ts` |
| 测试：`test:process`（Memory + SQLite 双跑，含真实子进程） | `domain/test/test-task-process-recovery.ts` |

### 12.2 状态语义

```text
turn completed
  -> listOpenProcesses(task) 非空
  -> parkAttempt: running -> waiting_process（释放 lease，保留 attempt/checkpoint）
  -> 进程退出：terminal record + process-completed 事件（同一事务）
  -> 观察：无 open 进程 -> wakeProcessWait: waiting_process -> running（attempt 不变）
  -> 注入进程结果（写一条 user 消息 + 清 checkpoint）
  -> 新的 turn 重新推理，再进入 verifying
```

判定规则：

- 进程存活（`process.kill(pid, 0)`）→ 继续等待；
- 有 terminal record → `ready`，只唤醒一次；
- `starting` 且无 pid、或 pid 消失且无 terminal record → 超过 `processGraceMs`（默认 2s）后 `unknown` → 任务 `blocked`，**不重跑命令**；
- 每次唤醒只回注一次：`wakeProcessWait` 在同一事务里把已 settle 的记录写成 `consumed_at`。

新增事件：`process-intent`、`process-started`、`process-observed`、`process-completed`、`process-failed`、`process-cancelled`、`process-unknown`、`task-waiting-process`、`task-woken`、`process-results-injected`。

### 12.3 与计划的三点偏差

1. **唤醒用轮询而不是事件回调**：编排器按 `processObservationIntervalMs`（默认 5s）扫描 `waiting_process` 任务。`JobRegistry.onSettled` 已经提供了「终态落库后」的钩子，统一唤醒器留给 P3-D；当前实现能在进程退出后 5s 内推进，且重启后行为一致。
2. **结果注入方式**：唤醒时不重放 checkpoint，而是把进程结果写成一条 task transcript 的 user 消息并清空 `checkpointId`，让下一次 turn 真正重新推理。原因是 checkpoint 可能停在 `after_llm`，直接回放会把「模型已经说完」当成结论。
3. **spawn 前崩溃按 `unknown` 处理**：计划测试矩阵写的是「任务可重试」，但崩溃点可能落在 `spawn()` 与「写 pid」之间，两者不可区分。按计划 §2.2 的边界（「无法证明安全恢复时进入 `blocked`，不能静默重跑」）保守处理，等人工显式恢复。

### 12.4 验收

```text
pnpm -r typecheck                        passed（domain/cli/server/web/desktop）
pnpm --filter @plain-agent/domain test:process   passed（memory + sqlite 各 8 组，含真实子进程）
pnpm --filter @plain-agent/domain test:tasks     passed
pnpm --filter @plain-agent/domain test:jobs      passed
pnpm --filter @plain-agent/domain test:logfile   passed
pnpm --filter @plain-agent/domain test:loop      passed
pnpm --filter @plain-agent/domain test:subagent  passed（33）
```

### 12.5 仍未实现

- P3-C：审批与 `ask_question` 的 `waiting_user` 持久化 → 权限路径已落地，见 §13；
- P3-D：统一事件唤醒器 → 已落地，见 §14；
- P3-E：**Server 任务 API 未做（延期）**，见 §17；Desktop 任务面板与审批 UI 已落地，见 §15；
  CLI 侧已落地 `task list/status/resume/cancel/approvals/approve/reject`，见 `docs/CLI-TASK-COMMANDS.md`；
- P3-F：Cron / Heartbeat。

`TaskOrchestrator.observeWaitingProcesses()` 是公开方法，Server/Desktop 后续接任务 API 时可以直接复用，
不需要再复制一套等待判定。

另外，`waiting_process` 目前只由「编排器 turn 结束」触发；如果模型在同一次 turn 里持续等待后台进程而不是结束 turn，仍会走原有的 `job_output` 轮询语义，这一层留给 P3-D 统一。

---

## 13. P3-C 实施状态（2026-12-01，权限路径）

`asks` 模式下的危险工具审批已可跨重启恢复，`waiting_user` 不再是空状态。

### 13.1 已落地

| 能力 | 位置 |
|---|---|
| 审批模型、`ApprovalRequiredError`、TTL（默认 24h） | `domain/src/tasks/approvals.ts` |
| `task_approvals` 表 + `(task_id, attempt, call_id)` 部分唯一索引 | `domain/src/tasks/sqlite.ts` |
| Store 契约：`createApproval` / `decideApproval` / `listPendingApprovals` / `findApprovalForCall` / `expireApprovals` / `parkForUser` / `wakeFromUser` | `domain/src/tasks/store.ts` |
| Memory 等价实现 | `domain/src/tasks/memory.ts` |
| `permissionCheck` 带 callId，ask 模式下落库并抛 `ApprovalRequiredError` | `domain/src/agent.ts` |
| `AgentTurnResult.status = 'waiting_user'`（类型原本已预留） | `domain/src/agent.ts` |
| 编排器：turn 返回 waiting_user -> `parkForUser`；`resume()` 检查 pending；`recover()` 唤醒已决策任务、`expireApprovals()` | `domain/src/tasks/orchestrator.ts` |
| CLI：`task approvals` / `task approve` / `task reject` | `cli/src/commands/task.ts` |
| 测试：`test:approval`（Memory + SQLite）、`test:task`（CLI） | `domain/test/test-task-approval.ts`、`cli/test/task-command.ts` |

### 13.2 流程

```text
tool needs approval (permissionMode='ask' + dangerous + 有 TaskStore)
  -> createApproval(taskId, attempt, callId)   [pending 落库]
  -> throw ApprovalRequiredError
  -> agent 捕获 -> turn.status = 'waiting_user'（after_llm checkpoint 保留 pendingToolCalls）
  -> orchestrator.parkForUser: running -> waiting_user（释放 lease，attempt 不变）
  -> 用户: pnpm cli task approve <id>
  -> decideApproval: pending -> allowed（只能决策一次）
  -> orchestrator.resume: wakeFromUser（接管 lease）-> execute(adopted attempt)
  -> agent.resume 从 checkpoint 重放 pendingToolCalls（同一个 callId）
  -> permissionCheck 命中 allowed -> 工具真正执行
```

### 13.3 决策语义

- 审批绑定 `(taskId, attempt, callId)`：**新 attempt 查不到旧审批**，stale answer 不会放行新执行；
- `allowed` 才会放行；`denied` / `expired` / `cancelled` 一律按拒绝处理，工具拿到「[权限拒绝]」继续推理；
- 同一审批只能决策一次，二次决策返回 false（CLI 会提示「未生效」）；
- 过期由 `expireApprovals()` 统一标记，`listPendingApprovals()` 只返回未过期的；
- 没有持久任务（交互式 `submit()`）时保持原行为：ask 模式直接返回 false，不写库。

### 13.4 与计划的偏差

1. **审批与提问共用一张表**：question 类在 §16 补上了（`permissionCheck` 里先于工具执行拦截，
   工具恢复时直接读取已落库答案）。
2. **决策后由唤醒器推进**：`decideApproval` 之后由调用方登记 `approval_granted/approval_rejected` 唤醒，
   唤醒器 drain 时统一调用 `resume()`（见 §14）。
3. **审批入口**：当时只有 CLI；2026-12-01 的 P3-E 已补上 Desktop 任务面板与审批 UI（§15），
   现在两端都能处理 `waiting_user`。

### 13.5 验收

```text
pnpm -r typecheck                                  passed
pnpm --filter @plain-agent/domain test:approval     passed（memory + sqlite）
pnpm --filter @plain-agent/cli test:task            37/37
pnpm --filter @plain-agent/domain test:process      passed
pnpm --filter @plain-agent/domain test:tasks        passed
pnpm --filter @plain-agent/domain test:loop         passed
pnpm --filter @plain-agent/domain test:subagent     passed（33）
```

---

## 14. P3-D 实施状态（2026-12-01，统一唤醒器）

外部事件（进程结束 / 审批决策）不再靠各自调用方硬编码 `resume()`，而是统一登记成持久化唤醒，
由 `WakeupCoordinator` 判定条件后推进。

### 14.1 已落地

| 能力 | 位置 |
|---|---|
| 唤醒模型、优先级、`WakeupCoordinator` | `domain/src/tasks/wakeup.ts` |
| `task_wakeups` 表 + `(task_id, reason, source_id, attempt)` 唯一索引 | `domain/src/tasks/sqlite.ts` |
| Store 契约：`createWakeup` / `listPendingWakeups` / `claimWakeup` / `releaseWakeup` / `consumeWakeup` / `listWakeups` | `domain/src/tasks/store.ts` |
| Memory 等价实现 | `domain/src/tasks/memory.ts` |
| 进程终态落库后自动登记 `process_completed` | `domain/src/tasks/process-tracker.ts` |
| 编排器 `notifyWakeup()` / `drainWakeups()`，`recover()` 先 drain 再扫任务 | `domain/src/tasks/orchestrator.ts` |
| CLI `approve/reject` 登记 `approval_granted/approval_rejected` | `cli/src/commands/task.ts` |
| 测试 `test:wakeup`（Memory + SQLite） | `domain/test/test-task-wakeup.ts` |

### 14.2 语义

```text
事件 -> createWakeup（幂等）-> pending
drain: claimWorker -> 判定
  resume  条件满足  -> resume() -> consume
  wait    条件不满足 -> release(available_at = now + retryDelay) 不消耗 attempt
  drop    任务终态/已不在等待 -> consume
```

- 幂等键：`(taskId, reason, sourceId, attempt)`；同一事件重复登记不会重复唤醒；
- 优先级：`approval_granted` > `approval_rejected` > `process_completed` > `child_completed` > `lease_expired` > `manual`；
- 判定条件：审批看是否还有 pending，进程看是否还有 open process，子任务看是否还有 queued/running；
- 手动唤醒同样受条件约束（不能绕过未满足的等待）；
- resume 抛错时释放回 pending，事件不丢；
- 唤醒器自己不执行 Agent，只调用编排器 `resume()`；`claimed` 带 worker + `available_at` guard，多 worker 不重复处理。

### 14.3 与计划的偏差

1. **仍是「登记 + 轮询 drain」而不是纯推送**：事件发生时只做 enqueue，`WakeupCoordinator` 按
   `wakeupIntervalMs`（默认 1.5s）drain。真正的事件推送需要宿主（Desktop/Server）在进程内保持长连接，
   当前 CLI 每次命令都是短进程，轮询是唯一可靠形态。
2. **`child_completed` 已接线**（2026-12-01 补充）：`wait_subagent` 前拦截 → `waiting_child`，
   子任务终态由 `SubagentRuntime` 登记唤醒；`lease_expired` 仍由 `recoverExpiredTasks()` 推进，
   没有独立生产者（租约恢复本身就是触发源）。见 §14.5。
3. **P3-B 的 5s 进程观察保留为安全网**：它与 `process_completed` 唤醒并存，`wakeProcessWait` 的
   `status='waiting_process'` guard 让两者不会重复推进。

### 14.4 验收

```text
pnpm -r typecheck                                passed
domain test:wakeup                               passed（memory + sqlite，8 组）
domain test:approval / test:process / test:tasks  passed
cli test:task                                    37/37
domain test:loop / test:subagent                 passed
```

### 14.5 `child_completed` 接线（2026-12-01）

之前 `wait_subagent` 是在工具内部 `await`，父任务一直占着租约阻塞；`waiting_child` 状态没有生产者，
唤醒器里 `child_completed` 只有判定。现在补成完整链路：

```text
模型调用 wait_subagent
  -> permissionCheck 拦截（工具执行前）
  -> 还有 queued/running 的子任务 -> throw ChildWaitRequiredError(childIds)
  -> turn.status = 'waiting_child'
  -> orchestrator.parkForChild: running -> waiting_child（释放 lease，attempt 不变）
  -> 子任务终态：SubagentRuntime.finish -> createWakeup(child_completed, sourceId=childRunId)
  -> WakeupCoordinator: 父任务 waiting_child 且无未结束子任务 -> resume
  -> 从 checkpoint 重放 wait_subagent（子任务已结束，直接返回结果）
```

- Store 新增 `parkForChild` / `wakeFromChild`（SQLite + Memory，行为一致）；
- `SubagentRuntime.finish()` 在所有终态（completed/failed/cancelled/blocked）后调用
  `notifyParentOfChild()`，spawn 失败路径同样登记；
- 幂等键 `(taskId, child_completed, childRunId, attempt)`：重复完成不会重复唤醒；
- `recover()` 对 `waiting_child` 不再直接 `blocked`：子任务未结束就 defer，结束就恢复；
- 子任务等待不再依赖 `wait_subagent` 的 timeout 语义，改由唤醒器推进（无模型运行时也成立）。

验证：

```text
domain test:subagent   39 通过（新增 child_completed 生产者与幂等断言）
domain test:wakeup     passed（新增 park/wake、判定等待、编排器端到端）
```

---

## 15. P3-E 实施状态（2026-12-01，Desktop 任务面板）

任务状态和审批第一次有了图形入口。渲染层是共享的 `@plain-agent/web` 组件，
桌面端通过 IPC 取数据；Web 端未实现这些接口时入口自动隐藏。

### 15.1 已落地

| 能力 | 位置 |
|---|---|
| 任务面板组件（列表 / 详情 / 审批 / 进程 / 验证 / 事件） | `web/src/Tasks.tsx` |
| 客户端可选接口（`listTasks` / `getTaskDetail` / `listPendingApprovals` / `decideApproval` / `cancelTask` / `resumeTask`） | `web/src/api-client.ts`、`web/src/desktop-client.ts` |
| 主进程服务：任务查询、审批决策 + 唤醒、取消、恢复 | `desktop/src/main/agent-service.ts` |
| IPC：`tasks:list` / `tasks:getDetail` / `tasks:pendingApprovals` / `tasks:decideApproval` / `tasks:cancel` / `tasks:resume` | `desktop/src/main/index.ts`、`desktop/src/preload/index.ts` |
| 共享类型 `TaskDetail` / `TaskActionResult` | `desktop/src/shared/desktop-api.ts` |
| 标题栏入口（仅桌面端显示） | `web/src/App.tsx` |
| 面板样式 | `web/src/extensions.css` |

### 15.2 交互

- 标题栏点「长任务」（列表图标）打开面板；左侧按更新时间倒序列出任务，带状态图标、
  尝试次数和「待审批 N」徽标；右侧是选中任务的详情。
- 审批卡片直接「批准 / 拒绝」：落库决策 → 登记 `approval_granted/rejected` 唤醒 →
  后台异步 `resume()`，面板 2 秒后刷新到新状态。
- 详情页可「恢复」（waiting_user / waiting_process / blocked / queued）和「取消任务」。
- 数据每 2 秒轮询一次：状态由编排器推进，界面只做展示与决策。

### 15.3 怎么触发审批

1. 设置里把 `permissionMode` 换成 `ask`（默认 `standard`）；
2. 让 Agent 调用危险工具（`bash` / `write_file` / `edit_file` / `job_kill` / `create_skill`）；
3. 任务转 `waiting_user`，标题栏「长任务」里出现待审批，或在 CLI 用 `pnpm cli task approvals`。

### 15.4 验收

```text
pnpm -r typecheck                 passed（domain / cli / server / web / desktop）
pnpm --filter @plain-agent/desktop typecheck       passed
pnpm --filter @plain-agent/desktop typecheck:web   passed
pnpm build（electron-vite）       passed
```

构建提示：`electron-vite build` 在本机默认 `%TEMP%` 下会遇到 esbuild 清理临时文件
`Access is denied`（与本次改动无关），把 `TEMP/TMP` 指到工作区目录即可正常打包。

### 15.5 仍未实现

- **Server 任务 API：未做（延期）**，见 §17；其余未实现项：
- 全局审批角标/系统通知（面板内轮询，不弹通知）；
- 任务面板的 Desktop 自动化测试（当前只有 typecheck + 构建验证，逻辑层由 domain 测试覆盖）。

---

## 16. P3-C.2 `ask_question` 持久化（2026-12-01）

提问类的人工输入也走 `waiting_user` 了：桌面端在任务面板里直接回答，CLI 用 `task answer`。

### 16.1 机制

```text
模型调用 ask_question
  -> permissionCheck 里先于工具执行拦截（tool.name === 'ask_question'）
  -> createApproval(kind='question', questions, callId)   [pending]
  -> throw ApprovalRequiredError -> turn.status='waiting_user'
  -> 用户回答：CLI `task answer` / 面板输入框
  -> decideApproval(allowed, answer=[...]) + 唤醒
  -> resume 从 checkpoint 重放同一个 tool call
  -> permissionCheck 看到 allowed -> 放行
  -> ask_question 工具从库里读到 answerJson，直接返回 Q/A，不再阻塞
```

要点：

- 拦截点放在 `permissionCheck`（工具执行之前），因为这个位置的异常能冒泡到编排器，
  而工具内部的 await 只会把 turn 挂死；
- 答案以 JSON 数组落库，恢复时按问题顺序格式化；不再依赖进程内 `registerInteraction`；
- 交互式会话（无 TaskStore）保持原行为：工具照旧阻塞等待 `submitInteractionAnswer`；
- 权限审批和提问共用 `task_approvals`，`kind` 区分，`approve/reject` 与 `answer` 分别校验类型。

### 16.2 入口

- 桌面端：任务面板里 question 类审批显示问题正文 + 选项 + 输入框，多问题逐个回答；
- CLI：`pnpm cli task answer <审批 ID> "回答"`，多问题用重复 `--answer`。

### 16.3 验收

```text
domain test:approval                 passed（含 ask_question 读取已落库答案，memory + sqlite）
cli test:task                        42/42（含 task answer 与类型校验）
pnpm -r typecheck                    passed
```

### 16.4 仍未实现

- 提问的选项多选（`multiSelect`）在面板里按单选处理，多选用文本回答；
- 提问超时语义：持久任务不再走 10 分钟进程内超时，改由审批 TTL（24h）约束。

---

## 17. 未做清单（明确延期，不是遗漏）

以下能力**没有实现，且按决定延期**。它们不属于 P3-A ~ P3-D 的可靠性闭环，
不影响 Desktop / CLI 上的任务、验证、审批、问答与恢复。

### 17.1 Server 任务 API（§10 #11，未做）

| 项 | 现状 |
|---|---|
| HTTP 任务端点（创建/查询/取消/恢复/审批决策） | ❌ 未实现 |
| SSE 任务事件（订阅 TaskStore 事件、按 seq 续传） | ❌ 未实现 |
| `AgentManager` 与任务状态机的关系 | 仍是**会话级内存队列**，重启不恢复 |
| Web 端任务面板入口 | ❌ 不显示（`WebClient` 未实现 `listTasks` 等可选接口，`App.tsx` 自动隐藏） |

**影响范围（只有这些）：**

1. 通过 HTTP/SSE 使用 plain-agent 的客户端拿不到任务列表、时间线和审批；
2. Server 进程重启后，正在会话里跑的任务不会恢复（CLI / Desktop 会恢复）；
3. 浏览器端无法审批 `permissionMode='ask'` 的任务——必须在 Desktop 或 CLI 处理。

**已经为它准备好的东西（做的时候不用重新设计）：**

- `TaskStore` 全部能力（任务/事件/检查点/验证/进程/审批/唤醒）都在 domain，与传输层无关；
- `TaskOrchestrator.observeWaitingProcesses()`、`notifyWakeup()`、`drainWakeups()` 已公开；
- `AgentClient`（`web/src/api-client.ts`）已预留可选任务方法，实现即点亮同一套面板；
- 计划 §3 Step 5 已写明边界：**Server 只做适配，不复制状态机**，任务状态以共享 `TaskStore` 为准。

**触发条件（满足任一再立项）：**

- 需要浏览器/多客户端共享同一份任务状态；
- 需要 Server 重启后继续跑长任务；
- 需要把审批暴露给非桌面客户端。

**启动时的大致工作量**：`server/src/manager.ts` 接入 `TaskOrchestrator` + 一组 `GET/POST /tasks*`
路由 + SSE 任务事件流（复用现有 SSE 帧格式）+ Web 端 `WebClient` 实现任务接口，约 1~2 个正常迭代。

### 17.2 其他延期项

- `ask_question` 的 `multiSelect` 多选控件（当前按单选 + 文本处理）；
- 全局审批角标 / 系统通知（面板内轮询）；
- Desktop 任务面板的 UI 自动化测试（逻辑层由 domain 测试覆盖）；
- P3-F Cron / Heartbeat（计划原本就排在最后）；
- 分布式 worker、多租户、side-effect exactly-once（计划明确排除）。

### 17.3 代码里的标记

`server/src/manager.ts` 顶部注释已标注「长任务 API 未实现」并指向本节，
避免后来者误以为 Server 已经支持持久任务。
