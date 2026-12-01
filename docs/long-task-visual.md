# 长任务图解

> 三张图看懂：状态怎么走、一个 turn 怎么跑、崩了怎么续。
> 图是 SVG，可直接用浏览器打开；对应实现见 `domain/src/tasks/`。

## 0. 先看一个真实案例

![真实案例：修复 /login 500](diagrams/long-task-case.svg)

任务：*修复 `/login` 的 500 错误，并跑 `pnpm test` 验证。*

| 阶段 | 状态 | 为什么变 |
|---|---|---|
| 用户提交 | `queued` | `orchestrator.createTask()` 插入 tasks 行 |
| worker 认领 | `running` | `claimTask`：attempt=1、lease 60s |
| Turn 1 读文件 + 跑测试 | `running` | 工具调用，测试 3 failed |
| 10 轮预算用完 | `paused` | `runTurn` 每 turn 最多 10 轮；不是失败 |
| orchestrator 续跑 | `running` | `resume(checkpointId)` |
| Turn 2 改代码 + 测试通过 | `running` | 模型返回 completed |
| required 验证 | `verifying` | `beginVerification`：模型说完成不算 |
| 检查通过 | `completed` | `concludeVerification(passed)` |

关键点：**`paused` 不是失败，是时间片用完；`verifying` 不是多余，是“模型自述完成”和“任务真正完成”之间的关卡。**

## 1. 状态机

![长任务状态机](diagrams/long-task-lifecycle.svg)

- `queued → running` 由 `claimTask` 触发，`attempt + 1`，拿 60s 租约。
- `running` 可以进入 `waiting_*`、`blocked`、`verifying`、`paused`、终态。
- `paused` 是 **turn 级返回值**：orchestrator 通常会立刻 `resume`，所以 DB 里很少看到它停留。
- `verifying` 只由 `verification.mode='required'` 进入；通过后 `completed`，失败后 `failed`。

## 2. 一个 turn 的时序

![一个 turn 的时序](diagrams/long-task-turn.svg)

```
claim → runTurn/resume → loadTaskContext（消息 + 锚点）
      → prepareContext（只对 delta 摘要）
      → agentLoop（LLM + tools）
          → onMessage（消息双写）
          → onBoundary（checkpoint 事务）
      → turn result（completed/paused/blocked）
```

- 每个 turn 默认最多 10 轮。
- `paused` 会带着 `checkpointId` 回到 orchestrator，`resume` 后继续。
- checkpoint 写入是原子的：`task_checkpoints` + `tasks.checkpoint_id` + `task_events`。

## 3. 崩溃恢复

![崩溃恢复流程](diagrams/long-task-recovery.svg)

```
租约过期 → recoverExpiredTasks（queued / failed / interrupt verifying）
        → resume(taskId)
        → 读 checkpoint
            ├ after_llm + complete → 直接返回最后回答
            └ 其他 → prepareReplay
                  ├ 已 completed → 补 tool 消息
                  ├ started + unsafe → blocked
                  └ 未开始 / safe → 重放
        → executeTaskTurn(startIteration, resumeToolCalls)
```

## 4. 表关系（文字版）

```
sessions
  └─1:N─ tasks
            ├─1:N─ task_events          (审计/重放)
            ├─1:N─ task_checkpoints     (恢复点)
            ├─1:N─ task_verifications   (验收)
            │          └─1:N─ task_verification_checks
            ├─1:N─ messages             (task_id 非空 = 任务 transcript，逻辑关联)
            └─1:1─ conversation_anchors (scope = task:<sid>:<tid>，逻辑关联)
            └─自引用 parent_id / root_id（子 Agent 树）
```

一条时间线上的写入顺序：

| 时刻 | 表 | 写什么 |
|---|---|---|
| 创建 | `tasks` + `task_events` | `queued` + `task-created` |
| 认领 | `tasks` + `task_events` | `running`、attempt、lease + `task-claimed` |
| 每条消息 | `messages` ×2 + `task_events` | 会话视图 + 任务视图 + `message-persisted` |
| 工具 | `task_events` | `tool-call-started/completed` |
| LLM 边界 | `task_checkpoints` + `tasks` + `task_events` | 断点 + 指针 + `checkpoint-created`（事务） |
| turn 暂停 | `task_events` | `turn-paused` / `turn-continued` |
| 验证 | `task_verifications` + checks | 逐项结果 + `output_ref/tail` |
| 完成 | `tasks` + `task_events` | 终态 + `result_json` + 释放租约 |
