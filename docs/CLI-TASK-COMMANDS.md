# CLI `task` 子命令

长任务（持久化 `TaskRecord`）的观察与操作入口。代码：`cli/src/commands/task.ts`。

## 为什么需要它

CLI 和 Desktop 的每次提交都走 `TaskOrchestrator.run(...)`，所以每次对话都会产生一条持久任务。
在此之前只能挖 SQLite 看状态，这个子命令补上了最小可用的观察面。

## 命令

```bash
pnpm cli task list   [--limit N] [--status <s,s>] [--session <id>] [--json]
pnpm cli task status <id> [--json]
pnpm cli task resume <id>
pnpm cli task cancel <id>
pnpm cli task help
```

- `<id>` 支持唯一前缀（列表里显示的 8 位）。
- `list` / `status` / `help` **不需要 API Key**；`resume` 会真正调用模型，需要 `API_KEY`。
- 任务库按启动时的 `cwd` 分：`pnpm cli` 从仓库根启动时实际 cwd 是 `cli/`，
  所以库文件是 `~/.plain-agent/projects/D--project-plain-agent-cli.db`。
  `task list` 末尾会打印当前库路径。

## 输出示例

```text
共 4 个任务

  ID         状态               尝试     更新时间       进程     提示词
  ------------------------------------------------------------------------------------------------
  dec5a79a   ▶️  running         1/2      刚刚           -        扫描依赖里的已知漏洞
  af2e654d   🚫 blocked          1/2      刚刚           -        部署到预发环境
            └─ process-state-unknown: call_9f8e7d:exited-without-terminal-record
  a0deda82   🔧 waiting_process 1/2      刚刚           1 运行   后台跑 sleep 45 后立刻结束
  e2617eef   ✅ completed       1/2      刚刚           -        pnpm -r typecheck 然后报告结果
```

`task status` 会展开：状态/尝试/租约、验证策略与逐检查证据（exit code、耗时、输出尾部）、
后台进程（pid、日志路径、是否已回注）、最近 12 条事件。

## 状态含义

| 状态 | 含义 | 会自己动吗 |
|---|---|---|
| `queued` | 待执行 | 会被 claim |
| `running` | 执行中，持有租约 | 租约到期后可被恢复 |
| `waiting_process` | 等后台进程结束，**不持有租约** | 进程结束后自动唤醒（≤5s 轮询） |
| `waiting_child` | 等子任务 | 目前恢复时转 `blocked`（P3-D 处理） |
| `waiting_user` | 等审批/回答 | 尚未实现持久化（P3-C） |
| `verifying` | 验证检查执行中，持有租约 | 崩溃后继续验证，不重跑 turn |
| `blocked` | 无法证明可安全恢复 | 需人工确认；不会自动重跑 |
| `completed` / `failed` / `cancelled` | 终态 | — |

## 与恢复语义的关系

- `task resume <id>` 对 `waiting_process` 是「观察一次」：进程都结束了才唤醒，否则保持等待。
- 对 `blocked` 任务不要直接删库重跑：先看 `error` 里的原因（例如
  `process-state-unknown: <callId>:exited-without-terminal-record`），确认副作用命令没有真正执行过，
  再决定是否重试。
- 对 `verifying` 任务 resume 会接管验证、跳过已 passed 的检查，不会重跑 Agent turn。

## 测试

```bash
pnpm --filter @plain-agent/cli test:task
```

用 `MemoryStorage` 覆盖：列表/过滤/JSON、短 ID 前缀解析、找不到任务的退出码、
cancel（含终态不重复取消）、未知子命令。
