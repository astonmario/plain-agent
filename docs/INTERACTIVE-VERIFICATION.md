# 交互式验证（写完就验）

> 状态：已实现，默认开启。
> 位置：`domain/src/verify/`
>
> 单次写入的即时反馈（格式化 + 回读）不在这里，见 [POST-EDIT.md](POST-EDIT.md)。

## 解决什么问题

在此之前，`domain/src/tasks/verification-*.ts` 里那套验证（检查项、git 证据、diff 指纹）
**只在 `TaskOrchestrator` 跑持久化任务时生效**。日常在 CLI / 桌面 / server 里对话写代码，
走的是 `PlainAgent.submit()`，完全不经过验证 —— agent 写完文件返回一句
`Successfully wrote N characters`，对不对没人知道。

现在补上了：**一轮任务里只要有文件被 `write_file` / `edit_file` 改过，就在收尾时跑一遍
项目自带的检查；没通过就把报告当成下一轮的任务描述，自动让它修一轮。**

## 流程

```
用户消息
   ↓
agentLoop（正常读写代码）
   ↓
touched 文件列表为空？ ──是──→ 跳过（不发事件）
   ↓ 否
只有 .md/.txt 改动？ ──是──→ 跳过
   ↓ 否
discoverProjectChecks() → 跑检查 → 发 verification 事件
   ↓
通过？ ──是──→ task-end，结束
   ↓ 否
autoFix && 未到 maxFixRounds？ ──否──→ task-end，把失败留在报告里
   ↓ 是
用同一个 taskId 再跑一轮，任务描述 = formatVerificationReport(report)
```

自动修复轮沿用同一个 `taskId`，所以事件、持久化、`stop()` 取消都落在同一次提交上，
不会在会话里冒出一个孤儿任务。默认最多修 1 轮 —— 验证不通过时反复重试是烧 token 的最快方式。

## 两条接入路径（很容易踩错）

这个仓库里「一轮任务」有两条执行路径，验证要在两边都挂上才算真的生效：

| 路径 | 触发者 | 挂在哪 | 自动修复 |
|---|---|---|---|
| `submit()` | server / 直接嵌 SDK | `PlainAgent.submit()` | ✅ 1 轮 |
| `runTurn()` | **CLI、桌面端**（都走 `TaskOrchestrator`） | `executeTaskTurn()` 的 completed 分支 | ❌ 只发事件 |

durable 路径（`runTurn`）**不做自动修复**：它有 checkpoint / 预算 / 中断恢复语义，
递归重入会把状态机搞坏。要修就由用户再说一句，或者给 CLI 传 `--verify` 让编排器的
`runVerificationFlow` 接管（那条路径会把验证失败标记成任务失败）。

两条路径不会重复验证：`runTurn` 里检测到任务自带 `verification` 策略时直接跳过交互式验证。

## 检查项是按项目探测的，不是写死的

`discoverProjectChecks(cwd)` 从工作区往上找项目根，按下面的顺序取，**不装任何新依赖**：

| 顺序 | 依据 | 生成的命令 |
|---|---|---|
| 1 | `package.json#scripts.typecheck`（或 `type-check` / `check:types` / `tsc`） | `npm run typecheck --silent` |
| 2 | `package.json#scripts.lint`（或 `lint:check` / `check`） | `npm run lint --silent` |
| 3 | `tsconfig.json` + `node_modules/.bin/tsc`（项目没写脚本时） | `node_modules/.bin/tsc --noEmit` |
| 4 | eslint 配置 + `node_modules/.bin/eslint` | `node_modules/.bin/eslint . --max-warnings=0` |
| 5 | `includeTests: true` 时才追加 | `npm run test --silent` |

`test` 默认不跑：它常常依赖数据库、端口、外部服务，跑错一次就把一次对话拖成几分钟。

探测结果按「项目根 + package.json/tsconfig 的 mtime」缓存，改了配置会自动失效。

在本仓库实测：

```json
{ "root": "D:\\code\\plain-agent", "sources": ["package.json#scripts.typecheck"],
  "checks": [{ "name": "typecheck", "cmd": "npm run typecheck --silent" }] }
```

注意根目录的 `typecheck` 是 `pnpm -r typecheck`，**每轮跑全仓**。把工作区指到子包即可：

```bash
# .env
WORKSPACE=domain
```

`WORKSPACE` 支持相对路径，以 **命中的 .env 所在目录** 为基准（不是 cwd —— 否则
`pnpm --filter cli dev` 会把 `domain` 解析成 `cli/domain`）。指到子包后探测结果变成：

```json
{ "root": "D:\\code\\plain-agent\\domain",
  "checks": [{ "name": "typecheck", "cmd": "npm run typecheck --silent" }] }
```

也就是 domain 自己的 `tsc --noEmit`。副作用是 `PathGuard` 的写边界也收到 domain，
agent 改不了 cli/web —— 这正是「只在这个包里干活」想要的行为。

## 配置

```ts
new PlainAgent({
  // ...
  verification: {
    enabled: true,              // 总开关，默认 true
    checks: [{ kind: 'command', name: 'typecheck', command: 'pnpm -C domain typecheck' }], // 覆盖自动探测
    timeoutMs: 120_000,         // 单检查超时，默认 120s
    totalTimeoutMs: 300_000,    // 整轮预算，默认 300s
    autoFix: true,              // 失败后自动补一轮，默认 true
    maxFixRounds: 1,            // 修复轮上限，默认 1，最多夹到 3
    alwaysRun: false,           // 没有改动也跑，默认 false
    includeTests: false,        // 探测时带上 test 脚本，默认 false
  },
});
```

检查项三选一，和任务验证共用同一套类型：

```ts
{ kind: 'command', name, command, timeoutMs?, cwd? }
{ kind: 'files-exist', name, paths: string[] }
{ kind: 'git-diff', name, allowEmpty?: boolean }
```

## 事件与渲染

新增事件类型 `verification`：

```ts
{
  type: 'verification';
  passed: boolean;
  round: number;                     // 0 = 用户那轮；1 = 自动修复轮
  durationMs: number;
  changedFiles: string[];            // 相对项目根
  checks: { name; status: 'passed'|'failed'|'skipped'; durationMs; error? }[];
}
```

事件里**只带摘要**，完整输出落在 `~/.plain-agent/verify/<sessionId>/<taskId>/NN-<name>.log`。
这样 SSE / ws 推给手机时不会被几万行编译错误撑爆，需要细节时按路径去翻。

CLI 与 web 已加渲染：

- 通过 → `✅ 验证通过（2 项，8.3s）`
- 未通过 → `⚠️ 验证未通过：typecheck（12.1s）`

桌面端和 server 不需要改：它们把 `AgentEvent` 原样转发，未知类型自行忽略。

## 已知边界

- **只跟踪 `write_file` / `edit_file`**。用 `bash` 重定向写出的文件（`echo x > y.ts`）不算改动，
  因此不会触发验证。这是刻意的取舍：给 bash 加文件追踪要么靠 mtime 全盘扫描（慢），
  要么靠解析命令（不可靠）。
- **durable 路径没有自动修复**。CLI / 桌面端走 `runTurn`，只发 `verification` 事件，
  不会自己重跑一轮。
- **monorepo 成本**：用 `WORKSPACE` 指到子包，或显式传 `verification.checks`。
  预算是有的（`totalTimeoutMs`），但超时只是止损，不是加速。
- **自动修复不保证成功**。修完仍然失败时，`verification` 事件会再发一次（`round: 1`），
  然后把控制权交回用户，不会无限重试。
- **验证可以取消**。`signal` 透传到每个检查子进程，点停止会 `killTree` 掉正在跑的 `tsc`/`eslint`。

## 自测

```bash
pnpm --filter @plain-agent/domain test:verify
```

覆盖：探测的四种兜底路径、通过/失败/混合结果、已取消的 signal、
报告文本、配置默认值与夹取、touched 文件表按会话隔离、
以及直接调用 agent 的验证入口（不经过 LLM）验证事件是否发出。

durable 路径（`runTurn`）的挂钩只有类型检查兜着，没有自动化测试 —— 它必须经过 LLM 才能跑通。

## 下一步（没做）

- durable 路径的自动修复：现在只发事件，要修得用户再说一句
- 快照 / `revert_turn`：现在验证能告诉你「改坏了」，但还不能一键撤
- 增量检查：只对改动的文件跑 eslint，而不是整个项目
