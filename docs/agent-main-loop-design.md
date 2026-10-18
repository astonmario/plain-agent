# Agent 主循环设计讲解

> 以 **plain-agent** 的真实实现为样本，讲清「Agent 主循环」为什么长这样、每一步在防什么坑。
> 读完你应该能：看懂任意一个 ReAct Agent 的循环代码；从零写一个；判断它会在哪里卡死、重复、烧钱。

**一句话版本**

主循环是一个**有上限的 `while`**：每轮把「完整对话 + 工具清单」交给 LLM；LLM 要么直接给最终答案（退出），要么给一批工具调用（执行、把结果按原顺序塞回对话、进入下一轮）。

```ts
while (iteration < maxIterations) {
  const reply = await llm(messages, tools);        // 想
  messages.push(reply);
  if (!reply.toolCalls?.length) return reply.content;  // 想完了，退出
  for (const call of reply.toolCalls) {            // 做
    const result = await execute(call);
    messages.push({ role: 'tool', tool_call_id: call.id, content: result }); // 看
  }
}
```

项目里剩下的代码，大多围绕这十几行展开——多出来的部分，全是**工程约束**：并发、取消、崩溃恢复、上下文预算、可观测性。

**目录**：0 结论 · 1 为什么需要循环 · 2 心智模型 · 3 分层架构 · 4 主循环全景 · 5 逐段拆解 · 6 完整时序 · 7 退出与中断 · 8 崩溃恢复 · 9 持久化表设计 · 10 工作记忆 · 11 事件流 · 12 外部输入 · 13 设计权衡 · 14 最小实现 · 15 自检清单 · 16 附录

---

## 0. 先看结论（TL;DR）

| 问题 | 答案 |
|---|---|
| 循环的「状态」存在哪？ | **只在 `messages` 数组里**。循环变量只有迭代计数，没有任何隐藏状态 |
| 什么时候结束？ | 模型这一轮**没有返回 `tool_calls`**，就认为它说完了 |
| 工具结果怎么给模型？ | 作为一条 `role: "tool"` 的消息，`tool_call_id` 与调用一一对应，**按原顺序**追加 |
| 为什么必须一一对应？ | OpenAI 兼容接口的硬约束：缺一条 `tool` 消息，下一轮直接 400 |
| 怎么防死循环？ | `maxIterations`（默认 150）；长任务另加「默认每 turn ≤ 10 轮 + 断点续跑」 |
| 怎么取消？ | `AbortSignal`，在 4 个检查点协作式退出；中断时补齐 `[已取消]` 的 tool 消息 |
| 崩了怎么办？ | 任务模式下每个边界落 checkpoint，`resume()` 从最近稳定点重放未完成的工具调用 |
| 数据存在哪？ | SQLite 单文件 10 张表；消息表用 `task_id` 区分「会话视图 / 任务视图」，复杂字段一律存 JSON，另有 `conversation_anchors` 存工作记忆 |
| 上下文太长？ | 压缩**发送副本**，完整历史永不丢；另有 `lookup_history` 工具按需回捞 |

---

## 1. 为什么需要主循环

### 1.1 LLM 只是一次函数调用

一次 Chat Completions 请求是**无状态**的：你给它一段消息，它给你一条回复。它不会「顺便」去读文件、跑命令、查数据库——它只能**说**它想做什么。

所以「Agent」和「聊天机器人」的差别不在模型，而在**循环**：

```
聊天：  user → LLM → 文本 → 结束
Agent： user → LLM → 工具调用 → 真实世界执行 → 结果 → LLM → … → 最终文本
```

### 1.2 循环解决的三个问题

| 问题 | 没有循环会怎样 | 循环怎么解决 |
|---|---|---|
| **信息不够** | 模型只能猜，或者要求用户补充 | 让它调用 `read_file` / `search` / `web_fetch` 去拿 |
| **要产生副作用** | 只能输出「请你自己执行 rm -rf」 | 让它调用 `bash` / `write_file`，结果回填确认 |
| **做错了要重来** | 一次答错就结束 | 工具报错 → 错误作为 `tool` 消息回填 → 模型换方法重试 |

这三件事共同要求：**同一个对话上下文里，允许「模型 → 环境 → 模型」反复往返**。这就是主循环。

### 1.3 ReAct 范式

学术界把它叫 **ReAct**（Reason + Act）：把「推理」和「行动」交替进行。

```
Thought: 我需要知道项目版本 → Action: read_file(package.json) → Observation: {...}
Thought: 版本是 0.1.0 → Answer: 项目名 plain-agent，版本 0.1.0
```

在工程实现里，Thought 是 assistant 的 `content`，Action 是 `tool_calls`，Observation 是 `role: "tool"` 的消息。**循环就是这三者的传送带。**

---

## 2. 心智模型：五个部件

```
① LLM          只会"想"和"说"，不会"做"
      │  产出 assistant 消息（可能带 tool_calls）
      ▼
② messages     循环唯一的状态，全部记忆都在这里
      │  循环从中读出 tool_calls
      ▼
③ Tools        唯一能改变世界的部件，返回字符串结果
      │  结果写回 messages（role = tool）
      ▼
④ 循环控制器    检查预算与取消，决定继续还是退出
      │  每步 emit 事件
      ▼
⑤ 观察者        UI 渲染、持久化、审计、断点
```

| 部件 | 职责 | 在 plain-agent 中的对应 |
|---|---|---|
| 模型 | 推理、决定下一步调什么工具 | `llm.ts` 的 `streamLLM()` |
| 消息历史 | 保存 system / user / assistant / tool 四条流 | `ChatMessage[]`，`agent.ts` 的 `fullMessages` |
| 工具 | 真正执行动作，返回字符串 | `tools/*.ts`，统一 `handler(args, ctx)` |
| 循环控制器 | 迭代、并发、取消、预算、边界 | `loop.ts` 的 `agentLoop()` |
| 观察者 | 事件流 + 持久化 | `EventEmitter` + `SessionStorage` |

**关键洞察**：循环本身几乎无状态，状态全在 `messages` 里。这带来三个能力：

1. **可重放**——把 `messages` 存下来，重启后能接着跑；
2. **可测试**——注入假 LLM 和假工具，循环逻辑可以单独测；
3. **可恢复**——只要消息和 checkpoint 在，进程崩了也不用从头来。

---

## 3. 分层架构：谁负责循环，谁负责外壳

```
适配层（CLI / HTTP+SSE / Electron / 子 Agent）
  │  submit() / stop() / runTurn() / resume()；订阅 'event' 渲染
  ▼
PlainAgent（会话外壳，有状态）
  │  消息三副本 · 压缩 · 技能目录 · 权限 · 持久化 · 后台 job · 多任务
  │  agentLoop(task, messages, ctx, tools, llm, maxIterations)
  ▼
agentLoop（纯循环，无全局状态）
  ├─► streamLLM(messages, toolSchemas)  ──► LLM 供应商（SSE）
  └─► tool.handler(args, ctx)           ──► 工具集 read/write/bash/web…
```

为什么要拆成「外壳 + 纯循环」两层？

| 关注点 | 放在哪一层 | 原因 |
|---|---|---|
| 迭代、调模型、执行工具、回填消息 | `agentLoop` | 与运行环境无关，最容易测试和复用 |
| 会话历史、压缩、存储、权限、技能 | `PlainAgent` | 这些是「一次会话」级别的事，跨多次 `submit` |
| 渲染、输入、快捷键 | 适配层 | 完全解耦，换 UI 不动核心 |

> 源码：循环在 [loop.ts](../domain/src/loop.ts#L78-L306)，外壳在 [agent.ts](../domain/src/agent.ts#L430-L625)。
> `agentLoop` 不 import `EventEmitter`，只通过 `ctx.emitEvent` 往外发事件——这是它能被 `runTurn`、子 Agent 复用的前提。

---

## 4. 主循环全景

![Agent 主循环流程图](diagrams/loop-flow.svg)

*图 4-1：一次 `submit` 从进入循环到退出的完整路径。左边界那条长箭头是「下一轮迭代」的回边。*

*图的文字版（便于快速扫读）：*

```
submit
  └─ 组装 messagesToSend（压缩 / 技能目录 / 会话偏好）
       └─ agentLoop：追加 user 消息
            ├─ aborted? ──是──► stopped
            ├─ 调 LLM（SSE 流式，累加 tool_calls）
            ├─ 有 tool_calls?
            │    ├─ 否 ──► emit assistant + done ──► completed
            │    └─ 是 ──► push assistant + checkpoint(after_llm)
            │                └─ 分批执行（批内并发、批间串行、批前查 aborted）
            │                     └─ 按原顺序回填 tool 消息
            │                          └─ checkpoint(after_tools)
            └─ 回到「aborted?」，直到 maxIterations ──► max_iterations / paused
```

### 4.1 与源码一一对应的伪代码

```ts
async function agentLoop(task, messages, ctx, tools, llm, maxIterations = 150, options = {}) {
  if (options.appendTaskPrompt) {
    messages.push({ role: 'user', content: task });       // ① 任务注入
    await options.onMessage?.(...);
  }
  const schemas = tools.map(t => t.schema);               // ② 工具清单（schema）

  for (let i = 0; i < maxIterations; i++) {
    if (ctx.signal.aborted) return stopped();              // ③ 取消检查

    const reply = await streamAndAccumulate(messages, schemas, ctx); // ④ 调模型

    messages.push({ role: 'assistant', ...reply });        // ⑤ 固化本轮输出
    await options.onBoundary?.({ phase: 'after_llm', ... });

    if (!reply.tool_calls?.length) {                       // ⑥ 无工具 = 最终答案
      emit({ type: 'assistant', message: reply.content });
      emit({ type: 'done', result: reply.content });
      return { result: reply.content, stopReason: 'completed' };
    }

    const results = new Map<string, string>();                  // ⑦ 结果先按 id 收集
    for (const batch of planBatches(reply.tool_calls, tools)) { // ⑧ 分批执行
      if (ctx.signal.aborted) break;
      const outputs = await Promise.all(batch.map(call => executeToolCall(call, tools, ctx, options)));
      batch.forEach((call, j) => results.set(call.id, outputs[j]));
    }

    for (const call of reply.tool_calls) {                 // ⑨ 按原顺序回填
      messages.push({ role: 'tool', tool_call_id: call.id, content: results.get(call.id) ?? '[已取消]' });
    }
    await options.onBoundary?.({ phase: 'after_tools', ... });
  }
  return { result: `达到最大迭代次数 ${maxIterations}`, stopReason: 'max_iterations' };
}
```

### 4.2 一次迭代的七个动作

| # | 动作 | 目的 | 失败会怎样 |
|---|---|---|---|
| 1 | 检查 `signal.aborted` | 尽快响应取消 | 取消要等到下一次模型调用才生效 |
| 2 | 调模型（流式） | 拿到 content + tool_calls | 网络错误重试 3 次，AbortError 直接退出 |
| 3 | 追加 assistant 消息 | 固化「模型说过什么」 | 下一轮看不到自己刚说过的话 |
| 4 | `after_llm` 边界 | 落 checkpoint | 崩溃后这一轮白跑 |
| 5 | 判断有无 tool_calls | 决定继续/结束 | 误判会死循环或提前结束 |
| 6 | 分批执行工具 | 完成真实动作 | 有副作用的工具乱序 = 数据损坏 |
| 7 | 回填 tool 消息 + `after_tools` | 把观察结果交回模型 | 缺消息 → 下一轮 400；无 checkpoint → 无法恢复 |

---

## 5. 逐段拆解

### 5.1 进入循环前：上下文组装

`submit()` 在调用 `agentLoop` 之前做了一串「把这一轮该给模型看的东西拼好」的动作：

```
fullMessages（完整历史，永不删）
   │ 检查 token → 需要则压缩
   ├──────────────────────────► messagesToSend（本轮真正发出去的消息）
   │                                ▲ 追加技能目录到 system（只改副本）
   │                                ▲ 追加会话偏好到 system（只改副本）
   │                                ▲ agentLoop 往里 push user/assistant/tool
   └────── 结束后按「长度差」把新增消息同步回 fullMessages ◄──┘
```

对应源码 [agent.ts:491-578](../domain/src/agent.ts#L491-L578)。注意这里有一个**必须拷贝数组**的细节：

> `agentLoop` 会往 `messagesToSend` 末尾追加消息。如果它和 `fullMessages` 是同一个数组引用，
> 那么后面用 `messagesToSend.length - fullMessages.length` 计算「新增了几条」时结果永远是 0——
> 消息就永远不落库了。源码注释专门记了这个坑。

这就是「**发送副本**」原则：所有为本次请求做的加工（压缩、注入、改写 system）都只作用于副本，不污染持久化历史。

**`system` 消息是什么**：它是 `messages` 的第一条，用自然语言告诉模型「你是谁、怎么回答、有哪些技能、用户有什么偏好」。用户看不到它，但每轮请求都会重新发送并计费。plain-agent 的默认内容在 [prompt.ts:5-66](../domain/src/prompt.ts#L5-L66)，包含回答格式、`options` 块协议、会话偏好工具约定、子 Agent 使用指引；运行时再往这条消息末尾追加技能目录和会话偏好。

> `system` 不落库：构造时只放内存（`agent.ts:140`），加载历史时发现库里没有就在最前面补一条；压缩时单独保留，并可能再插入一条 `[对话状态 vN]` 的 system 摘要（见第 10 节）。

### 5.2 调模型：流式 + tool_calls 拼装

发给模型的是两样东西：`messages`（全量）和 `toolSchemas`（工具清单）。

```json
{
  "model": "deepseek-chat",
  "messages": [ ... 完整历史 ... ],
  "tools": [ { "type": "function", "function": { "name": "read_file", "parameters": {...} } } ],
  "stream": true
}
```

**为什么用流式？** 用户体验：模型吐字要几秒到几十秒，流式能把首字延迟从「整段生成完」降到「第一个 token」。但流式带来一个麻烦：**工具调用的 JSON 参数是被切碎的**。

```
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read_file","arguments":"{\"pa"}}]}}]}
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\":\"package.json\"}"}}]}}]}
data: [DONE]
```

所以循环里不能拿到一块就执行，必须先**按 `index` 归并**，等流结束再 `JSON.parse`。这就是 `ToolCallAccumulator` 的职责（[llm.ts:212-256](../domain/src/llm.ts#L212-L256)）：

```
分片 1: index=0, id=call_a, name=read_file, args='{"pa'
分片 2: index=0,                 name=read_file, args='th":"package.json"}'
                    ↓ 按 index 合并
结果:   { id: 'call_a', name: 'read_file', arguments: '{"path":"package.json"}' }
```

**重试策略**（[llm.ts:36-105](../domain/src/llm.ts#L36-L105)）：

| 情况 | 行为 |
|---|---|
| HTTP 429 / 500 / 503 | 指数退避重试，最多 3 次：`min(500 × 2^n, 4000)` ms |
| 其他非 2xx | 立即抛 `LLMError`，不重试 |
| `AbortError`（用户取消） | 直接抛出，**绝不重试**（否则取消会失效） |
| 流式解析失败的单行 | 跳过并告警，不中断整个流 |

### 5.3 分支：继续还是结束

判断条件只有一个：**这一轮有没有 `tool_calls`**。

| 模型返回 | 循环动作 | 结果 |
|---|---|---|
| 只有 `content` | 发 `assistant`、`done` 事件，返回 | `stopReason: 'completed'` |
| 有 `tool_calls`（可能同时有 `content`） | `content` 存进 assistant 消息，继续执行工具 | 下一轮 |
| `tool_calls` 的 `arguments` 不是合法 JSON | 不抛异常，回填「参数解析失败」的 tool 消息 | 模型下一轮自我修正 |

第三行很重要：**工具层的错误是「数据」，不是「异常」**。循环把错误变成一条消息喂回去，模型看到后通常会换个参数或换个工具重试——这正是 Agent 的自愈能力来源。

一次「自愈」的真实轨迹：

| 轮次 | 模型动作 | 工具返回 | 说明 |
|---|---|---|---|
| 1 | `write_file(src/new/a.ts)` | `目录不存在: src/new` | 失败被转成字符串回填 |
| 2 | `bash(mkdir -p src/new)` | `ok` | 模型读到错误，换了个办法 |
| 3 | `write_file(src/new/a.ts)` | `ok` | 重试成功 |
| 4 | 无 `tool_calls` | — | 输出最终回答，退出 |

如果第 1 步的异常直接冒泡，这个任务就死在第一次失败上了。

### 5.4 批次规划：并发与顺序的折中

一轮里模型可能一次给出多个工具调用。全串行太慢，全并发又会让有副作用的操作乱序。`planBatches()` 的规则（[loop.ts:18-44](../domain/src/loop.ts#L18-L44)）：

- **可并发**：`meta.concurrent ?? meta.readonly ?? false`（显式声明优先，否则「只读 = 可并发」）
- **连续的可并发调用合成一批**，批内 `Promise.all` 并发
- **不可并发的调用单独成批**，批与批之间严格串行，保持模型给出的顺序

举例：模型一次返回 A、B、C、D 四个调用。

| 调用 | 类型 | 可并发？ | 归入批次 | 执行方式 |
|---|---|---|---|---|
| A | `read_file` | ✓ | 批 1 | 与 B 并发 |
| B | `search` | ✓ | 批 1 | 与 A 并发 |
| C | `write_file` | ✗（有副作用） | 批 2 | 单独串行 |
| D | `read_file` | ✓ | 批 3 | 单独一批 |

注意 D：虽然它可并发，但它前面是 C，连续的可并发调用被打断了，所以 D 只能自己成批。**批次由「连续」决定，不是由「可并发」决定**——这样模型给的顺序才不会被并发打乱。

> 工具未找到时 `isConcurrent` 返回 `true`——因为「报错」没有副作用，无需为它阻塞其他调用。

**为什么结果要用 `Map<callId, result>` 收？** 因为并发完成的顺序不可预测，但写回历史必须按模型给出的 `tool_calls` 顺序。用 Map 解耦「完成顺序」和「写入顺序」。

### 5.5 工具执行流水线

`executeToolCall()` 一共八步（[loop.ts:311-385](../domain/src/loop.ts#L311-L385)）：

| 步 | 动作 | 说明 |
|---|---|---|
| 1 | 按名字找工具 | 找不到 → 回填「工具未找到」 |
| 2 | `JSON.parse(arguments)` | 失败 → 回填「参数解析失败」，不抛出 |
| 3 | `ctx.permissionCheck(tool, args)` | 危险工具需授权；拒绝 → 回填「权限拒绝」 |
| 4 | 再查 `signal.aborted` | 已取消 → 回填「已取消」 |
| 5 | 发 `tool_start` 事件 + `onToolCallStart` | UI 显示「正在执行…」 |
| 6 | `tool.handler(args, { ...ctx, toolCallId })` | 真正干活，注入本次调用 id |
| 7 | `onToolCallComplete` | 任务模式下落事件，供恢复时判断哪些跑完了 |
| 8 | 发 `tool_result` 事件（截断 500 字） | 完整结果仍进消息，只有事件展示截断 |

顺序上有个细节：**权限检查发生在取消检查之前**。这意味着任务被取消的瞬间，一个危险工具仍可能弹出授权请求。做交互式确认的产品，通常会把「取消检查」提到权限检查前面。

**事件里的 `result` 截断到 500 字，但消息里的 `content` 是完整结果**——前者给 UI，后者给模型。两者用途不同，不能共用一份数据。

### 5.6 结果回填：协议完整性

这是新手最容易写错的地方。看下面这个「看似合理」的实现：

```ts
// ❌ 错误：只回填成功的结果
for (const call of toolCalls) {
  const result = await run(call);
  messages.push({ role: 'tool', tool_call_id: call.id, content: result });
}
```

一旦某个工具抛异常、或者用户中途取消，这个循环 `break` 了，**assistant 消息里的 `tool_calls` 比 `tool` 消息多**。下一轮请求会直接被 API 拒绝：

```
Error: An assistant message with 'tool_calls' must be followed by tool messages
       responding to each 'tool_call_id'.
```

正确做法在 [loop.ts:227-250](../domain/src/loop.ts#L227-L250)：**不管执行成功、失败还是取消，每个 `tool_call.id` 都必须有一条对应的 `tool` 消息**。没执行的补 `[已取消]`。

```
assistant.tool_calls = [call_a, call_b, call_c]
tool 消息            = [结果 a, 结果 b, "[已取消]"]   ← 三条，一条不少
```

同理，工具执行抛出的异常也必须在 `executeToolCall` 内部被捕获并转成字符串，不能让异常冒泡打断循环——否则历史同样会残缺。

### 5.7 边界回调：把「循环」变成「可恢复的循环」

`onBoundary` 在两个位置被调用，这是恢复能力的支点：

| 边界 | 时机 | 携带信息 | 崩溃后含义 |
|---|---|---|---|
| `after_llm` | assistant 消息已入历史、工具还没跑 | `pendingToolCalls`、`nextAction: continue \| complete` | 「模型说了要调这些工具，但还没执行」 |
| `after_tools` | 所有工具结果已回填 | `pendingToolCalls: []` | 「这一轮完整结束，可以进入下一轮」 |

`PlainAgent` 在任务模式下把这两个边界写成 checkpoint（[agent.ts:867-908](../domain/src/agent.ts#L867-L908)），包含：

- `iteration`：第几轮（恢复时从这继续，不重置）
- `phase`：`after_llm` / `after_tools`
- `transcriptCursor`：消息条数水位（恢复时校验 transcript 是否完整）
- `pendingToolCalls`：还没执行完的调用

> 循环本身不需要知道「checkpoint」这个概念，它只负责在正确的位置喊一声。这是「纯循环 + 外壳负责持久化」带来的好处。

---

## 6. 完整时序：一次真实任务

任务：*「读取当前目录的 package.json，告诉我项目名称和版本」*（这是项目自带的验证用例，实测 2 轮迭代、1 次工具调用）。

![一次任务的时序图](diagrams/sequence.svg)

*图 6-1：两次迭代的完整往返。注意第二轮仍然发送完整 `messages`——`tool_result` 是在第二轮才被模型「看到」的。*

### 6.1 消息数组的逐步演化

| # | role | 内容（示意） | 谁写的 | 何时 |
|---|---|---|---|---|
| 1 | `system` | 系统提示 + 技能目录 + 会话偏好 | `PlainAgent` | 启动 / 每次提交前（仅内存，不落库） |
| 2 | `user` | 读取 package.json，告诉我名称和版本 | `submit` | 进入循环前 |
| 3 | `assistant` | `content: ""`，`tool_calls:[read_file({"path":"package.json"})]` | 第 1 轮 LLM | 迭代 1 |
| 4 | `tool` | `{"name":"plain-agent","version":"0.1.0",...}` | `executeToolCall` | 迭代 1 |
| 5 | `assistant` | 「项目名 plain-agent，版本 0.1.0」 | 第 2 轮 LLM | 迭代 2 |

关键点：**第 5 条是第 2 轮模型调用生成的**。模型在生成它之前，看到了 1-4 全部内容——包括自己上一轮的工具调用和工具返回。这就是「上下文即状态」的直接体现。

### 6.2 用户视角的事件时间线

```
task-start
user
iteration(1)
thinking
text_delta…（"我来看一下 package.json"）
tool_start(read_file, {path:"package.json"})
tool_result(read_file, 用时 3ms)
iteration(2)
thinking
text_delta…（"项目是 plain-agent，版本 0.1.0"）
assistant
done
task-end
```

事件是「**过程**」，返回值是「**结果**」。适配层靠事件做流式 UI，靠 `submit()` 的 `Promise` 拿最终答案。

---

## 7. 退出与中断

### 7.1 四种结束方式

| `stopReason` | 触发条件 | `result` | 后续 |
|---|---|---|---|
| `completed` | 某轮没有 `tool_calls` | 最终回答文本 | 发 `done`、`task-end`，落库 |
| `stopped` | 迭代顶部 / 批间 / 工具执行前发现 `aborted`，或流式调用抛 `AbortError` | `"[stopped]"` | 补齐 tool 消息后返回，历史仍然合法 |
| `max_iterations` | 跑满 `maxIterations` | 「达到最大迭代次数 N，任务未完成」 | 发 `assistant` 事件，但**不发 `done`** |
| `paused` | `pauseOnBudget` 且本次 turn 的预算用完 | `""` | 返回 `{ status:'paused', checkpointId }`，可 `resume` |

> `AgentLoopResult` 的类型里还留了 `'error'`，但循环内部从不返回它——异常一律向上抛，由 `PlainAgent` 捕获并转成 `error` 事件。

### 7.2 取消是「协作式」的

`AbortController` 只是**打一个标记**，不会杀线程、不会中断 `await`。真正停下来，靠代码在检查点主动看 `signal.aborted`。

| 检查点 | 位置 | 效果 |
|---|---|---|
| 每轮开始 | 循环顶部 | 最迟在下一轮开始时停 |
| 每批之前 | 批间 | 不会启动新的工具批 |
| 每个工具执行前 | `executeToolCall` | 不会启动单个工具 |
| LLM 流式中 | `fetch(..., { signal })` | 立刻抛 `AbortError`，不重试 |

写一个「可取消」的工具，长耗时操作必须自己监听信号：

```ts
async function bash(args, ctx) {
  const child = spawn(shell, ['-c', args.command], { stdio: ['ignore', 'pipe', 'pipe'] });
  const onAbort = () => child.kill();                      // 外部取消 → 杀子进程
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await collectOutput(child);
  } finally {
    ctx.signal.removeEventListener('abort', onAbort);
  }
}
```

> 同步密集计算、没检查信号的工具，取消会失效——文档里写「请求取消」而不是「强制停止」，就是这个原因。

### 7.3 上限该设多少

| 场景 | 上限 | 理由 |
|---|---|---|
| 交互式 `submit` | 150 轮 | 纯安全阀，防止模型抽风无限调用；正常任务 2-10 轮 |
| 持久化任务 `runTurn` | **默认每 turn ≤ 10 轮** | 单次调用不长时间占用进程；跑不完就 `paused`，由调度器 `resume` |
| 子 Agent | 独立上限 + 并发/深度限制 | 防止 Agent 递归生 Agent 导致指数爆炸 |

「150 轮」和「10 轮 + 续跑」是两种不同的设计：前者是**保险丝**，后者是**时间片**。长任务应该用后者——把一次大循环切成多个可持久化的 turn，进程重启也不丢进度。

---

## 8. 崩溃恢复：从最近稳定点续跑

恢复的入口是 `resume(taskId)`（[agent.ts:333-401](../domain/src/agent.ts#L333-L401)）。它先读最新 checkpoint，再根据状态决定「能不能直接收尾 / 要不要重放工具」。

```
resume(taskId)
  └─ 读取最新 checkpoint
       ├─ phase = after_llm 且 nextAction = complete
       │     └─► 直接取最后一条 assistant 文本返回，不再调模型
       │         （模型已经答完了，重放会重复工作）
       └─ 其他情况 ─► 重放未完成的 tool_calls
             ├─ 已有 tool-call-completed 事件 ─► 补一条 tool 消息（不重复执行）
             ├─ 已 started 且 replay = unsafe  ─► blocked（结果未知，不敢重试）
             └─ 未开始 / safe / idempotent     ─► 重新执行
```

### 8.1 重放安全性

`ToolMeta.replay` 是给「崩溃恢复」用的（[types.ts:106-118](../domain/src/types.ts#L106-L118)）：

| 策略 | 含义 | 例子 |
|---|---|---|
| `safe` | 重试无副作用或可接受重复 | `read_file`、`search`、`web_fetch` |
| `idempotent` | 同一个 `callId` 重试结果一致 | 带幂等键的写接口 |
| `unsafe` | 结果未知时**不能**重试 | `bash`（可能已经改了文件 / 发了请求） |

默认规则：`tool.meta.replay ?? (tool.meta.readonly ? 'safe' : 'unsafe')`。

### 8.2 为什么「已 started 且 unsafe」必须阻塞

设想崩溃发生在 `bash("pnpm publish")` 执行到一半时：命令可能已经发出去了，也可能没有。**重试可能发两次，不重试可能漏发**。两种选择都可能造成真实损失，所以正确做法是停下来，把决定权交给上层（人 / 调度器），并记录 `task-blocked` 事件。

这就是为什么循环要发 `onToolCallStart` / `onToolCallComplete` 两个事件——它们不只是给 UI 看的，还是恢复时判断「哪些工具真的跑完了」的**证据链**。

这些状态最终落在哪张表、字段长什么样，见第 9 节。

---

## 9. 持久化：数据库表设计与数据格式

前面的 checkpoint、transcript、后台任务回注，最后都要落到磁盘。plain-agent 用的是 **SQLite 单文件 + `node:sqlite` 的 `DatabaseSync`**（Node 22+ 内置，零依赖）；会话存储与任务存储**共用一个连接、一个库**——`SQLiteStorage.getTaskStore()` 直接把 `this.db` 交给 `SQLiteTaskStore`，所以表之间可以互相关联。

| 运行形态 | 数据库位置 |
|---|---|
| CLI / Server | `~/.plain-agent/projects/<cwd 转义后>.db`，按项目隔离 |
| Desktop | `<userData>/plain-agent.db`（开发环境 `<userData>/dev/plain-agent.db`） |
| Node 20 回退 | 加载不到 `node:sqlite` 时退化为 `MemoryStorage`，行为不变但不落盘 |

> 建表源码：[storage/sqlite.ts:38-101](../domain/src/storage/sqlite.ts#L38-L101)（会话侧）、[tasks/sqlite.ts:28-126](../domain/src/tasks/sqlite.ts#L28-L126)（任务侧）。

**四条统一约定**：

| 约定 | 具体做法 | 例子 |
|---|---|---|
| 时间 | `INTEGER`，Unix 毫秒（`Date.now()`） | `1760000005000` |
| 布尔 | `INTEGER` 0/1 | `truncated = 1` |
| 复杂结构 | 用 `TEXT` 存 JSON（多数列名以 `_json` 结尾） | `state_json`、`result_json` |
| 主键 | 会话/任务/检查点用 UUID 字符串；消息/事件用自增整数 | `messages.id = 42` |

> 下文展示的 JSON 都做了缩进便于阅读；库里实际是用 `JSON.stringify` 存的一行紧凑文本。

### 9.1 十张表与关系

```
sessions
  ├─1:N─ messages           (session_id；task_id 空=会话视图，非空=任务视图)
  ├─1:N─ events             (session_id)
  ├─1:N─ jobs               (session_id)
  ├─1:N─ tasks              (session_id)
  ├─1:N─ conversation_anchors (session_id；task_id 空=会话锚点，非空=任务锚点)
tasks
  ├─1:N─ task_events        (task_id)
  ├─1:N─ task_checkpoints   (task_id)
  ├─1:N─ task_verifications (task_id)
  │          └─1:N─ task_verification_checks (verification_id, idx)
  └─自引用 parent_id / root_id（子 Agent 任务树，depth 记层级）
```

![持久化 ER 图](diagrams/er.svg)

*图 9-1：9 张业务表与关系；`conversation_anchors`（工作记忆锚点）的结构见 10.1，为避免图过密未画入。实线是外键（1:N），虚线是 `messages.task_id` 的逻辑关联（N:1，无外键）。*

| 表 | 主键 | 一行代表 | 写入方 |
|---|---|---|---|
| `sessions` | `id TEXT` | 一个会话 | `createSession`（其它写入前会自动 ensure） |
| `messages` | `id INTEGER` | 一条 `ChatMessage` | `saveMessage` |
| `events` | `id INTEGER` | 一条 `AgentEvent` | `saveEvent`（`text_delta` 除外） |
| `jobs` | `id TEXT` | 一个后台 bash 任务 | `saveJob`（完成时 UPSERT） |
| `conversation_anchors` | `scope_key TEXT` | 一个会话/任务的工作记忆锚点 | `saveAnchor`（版本 CAS） |
| `tasks` | `id TEXT` | 一个长任务 / 子 Agent 任务 | `createTask` / `claim` / `transition` |
| `task_events` | `seq INTEGER` | 任务状态机事件 | `appendEvent` |
| `task_checkpoints` | `id TEXT` | 一个恢复点 | `commitCheckpoint` |
| `task_verifications` | `id TEXT` | 一次验证 | `beginVerification` |
| `task_verification_checks` | `(verification_id, idx)` | 验证中的一项检查 | `begin` / `finishVerificationCheck` |

**索引**（都是为具体查询路径建的）：

| 索引 | 用途 |
|---|---|
| `idx_messages_session(session_id, id)` | 按顺序读会话历史 |
| `idx_messages_session_task(session_id, task_id, id)` | 读某个任务的 transcript |
| `idx_events_session(session_id, created_at)` | 事件回放 |
| `idx_jobs_pending(session_id, consumed_at)` | 扫描待回注的后台任务 |
| `idx_tasks_claimable(status, lease_until, updated_at)` | worker 认领任务 |
| `idx_tasks_session(session_id, created_at)` | 会话下的任务列表 |
| `idx_tasks_parent(parent_id, created_at)` | 子任务查询 |
| `idx_task_events_task(task_id, seq)` | 从 cursor 增量回放 |
| `idx_task_checkpoints_task(task_id, created_at)` | 取最新断点 |
| `idx_task_verifications_task(task_id, attempt, started_at)` | 验证历史 |
| `idx_task_verification_checks_status(verification_id, status)` | 按状态找检查项 |

### 9.2 会话侧：sessions / messages / events

```sql
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  preferences_json TEXT,
  workspace TEXT,
  status TEXT CHECK(status IN ('active', 'archived')) DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  task_id TEXT,
  role TEXT CHECK(role IN ('system', 'user', 'assistant', 'tool')) NOT NULL,
  content TEXT,
  tool_call_id TEXT,
  tool_calls TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
```

#### sessions

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | UUID |
| `title` | TEXT | 可重命名；自动创建时是 `Untitled` |
| `created_at` / `updated_at` | INTEGER | 每次写消息、改偏好都会更新 `updated_at` |
| `preferences_json` | TEXT | 会话偏好 JSON；无偏好时为 NULL |
| `workspace` | TEXT | 绑定的工作区绝对路径；NULL = 默认目录 |
| `status` | TEXT | `active` / `archived`，带 CHECK 约束；**目前是预留字段**，写入后从不改变，也没有查询按它过滤 |

> `status` 当前不参与任何行为：`createSession` 只写 `active`，没有归档接口，`listSessions()` 也不按它过滤，`deleteSession()` 是硬删除。即使手工把某行改成 `archived`，CLI / Web 仍会把它列出来。它更像是给「归档而非删除」预留的钩子。

一行样例（纵向）：

```
id           = 7f3a2c10-9d4e-4a6b-8c1d-2e3f4a5b6c7d
title        = 读取项目信息
created_at   = 1760000000000
updated_at   = 1760000060000
status       = active
workspace    = D:\code\plain-agent
preferences_json = {"address":"老王","tone":"concise",...}
```

`preferences_json` 展开：

```json
{
  "address": "老王",
  "assistantName": "小 P",
  "tone": "concise",
  "language": "zh",
  "depth": "balanced",
  "updatedAt": 1760000059000
}
```

> `updatedAt` 在 `saveSessionPreferences` 写库时补上；所有偏好都清空时整列写 NULL（`hasPreferences()` 为 false）。

#### messages（重点：`task_id` 的双视图）

| 列 | 说明 |
|---|---|
| `task_id` | **NULL = 会话聚合视图**；非空 = 某个任务的独立 transcript |
| `role` | system / user / assistant / tool |
| `content` | 文本。`user`=用户输入；`assistant`=模型文本（纯工具调用时可为 NULL）；`tool`=**工具执行结果**（错误也是字符串）；`system` 不落库 |
| `tool_call_id` | 仅 `tool` 消息有值，对应 assistant 的 `tool_calls[].id` |
| `tool_calls` | JSON 数组；`function.arguments` 本身是**字符串**（JSON 里套 JSON） |

`submit()` 和 `executeTaskTurn.persistMessage()` 会把**同一条新消息写两行**：先写 `task_id=NULL`（给 UI 的会话历史），再写 `task_id=<任务 id>`（给恢复用的任务流水）。所以 `id` 会成对出现：

| id | task_id | role | content | tool_call_id | created_at |
|---:|---|---|---|---|---|
| 1 | `NULL` | user | 读取 package.json… | NULL | 1760000000100 |
| 2 | `t-9c21…` | user | 读取 package.json… | NULL | 1760000000101 |
| 3 | `NULL` | assistant | NULL（带 tool_calls） | NULL | 1760000005000 |
| 4 | `t-9c21…` | assistant | NULL（带 tool_calls） | NULL | 1760000005001 |
| 5 | `NULL` | tool | `{"name":"plain-agent",…}` | call_1 | 1760000005100 |
| 6 | `t-9c21…` | tool | `{"name":"plain-agent",…}` | call_1 | 1760000005101 |
| 7 | `NULL` | assistant | 项目是 plain-agent，版本… | NULL | 1760000009000 |
| 8 | `t-9c21…` | assistant | 项目是 plain-agent，版本… | NULL | 1760000009001 |

> 表中省略了 `tool_calls` 列：第 3/4 行非空（见下），其余为 NULL。

> `system` 消息不落库：构造时放在内存里，`loadHistory()` / `loadTaskContext()` 发现库里没有 system 会在最前面补一条，避免重复存一份固定前缀。

`tool_calls` 列里真正存的文本（注意转义）：

```
[{"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"package.json\"}"}}]
```

`JSON.parse` 之后是：

```json
[
  {
    "id": "call_1",
    "type": "function",
    "function": {
      "name": "read_file",
      "arguments": "{\"path\":\"package.json\"}"
    }
  }
]
```

> `messages` 的主键是自增的 `id`，**不是 `task_id`**：`task_id` 可空、不唯一，也没有唯一索引，只是「这条消息属于哪个视图」的筛选维度。
>
> 查询时务必带 `task_id IS NULL`（会话视图）或 `task_id = ?`（任务视图），否则会看到成对重复的消息。
>
> `messages.task_id` 没有外键约束：交互式 `submit()` 也会生成一个 task id 并写任务视图，但只有长任务才会在 `tasks` 表里有对应行。

同一批消息的两种读法（id 为示意）：

```
会话视图（task_id IS NULL）              任务视图（task_id = T1）
1  user       部署到测试环境              2  user       部署到测试环境
3  assistant  tool_calls                 4  assistant  tool_calls
5  tool       {...}                      6  tool       {...}
7  assistant  部署完成                    8  assistant  部署完成
9  user       再跑一下冒烟测试            （不属于 T1，不出现）
```

- **会话视图** = 用户在 UI 里看到的一条连续对话，跨多个任务、多轮 `submit`；
- **任务视图** = 某个长任务自己的上下文，`runTurn` / `resume` 只加载它，避免把别的任务的消息带进恢复现场。

> 两次 `saveMessage` 是两次独立写入，**不在同一事务里**；极端情况下（第二次失败或进程崩溃）会出现「有会话视图、缺任务视图」的消息。恢复以任务视图 + checkpoint 为准。

#### events

| 列 | 说明 |
|---|---|
| `type` | 与 `AgentEvent.type` 相同，单独存一列便于按类型过滤 |
| `data` | **完整事件对象**（包含 `type`、`timestamp` 和所有字段） |
| `created_at` | 落库时间；`loadEvents` 按它 ASC 排序 |

`type='tool_start'` 的一行：

```
id | session_id | type       | created_at
17 | 7f3a…      | tool_start | 1760000005000
```

`data` 原文：

```json
{
  "type": "tool_start",
  "tool": "read_file",
  "args": { "path": "package.json" },
  "callId": "call_1",
  "timestamp": 1760000005000
}
```

> 回放按 `created_at` 排序，而不是按 `id`；同一毫秒内的多条事件，顺序不保证与写入顺序一致。

> `text_delta` 不落库（`emitEvent` 里显式跳过），否则一次长回答会写入成百上千行。其余事件都可回放。

### 9.3 后台任务：jobs

```sql
CREATE TABLE IF NOT EXISTS jobs (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  command     TEXT NOT NULL,
  intent      TEXT,
  status      TEXT CHECK(status IN ('done', 'error')) NOT NULL,
  exit_code   INTEGER,
  output      TEXT,
  truncated   INTEGER DEFAULT 0,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  consumed_at INTEGER,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_jobs_pending ON jobs(session_id, consumed_at);
```

| 列 | 说明 |
|---|---|
| `status` | 只有 `done` / `error`——行在**任务完成时**才写入，没有 running 状态 |
| `exit_code` | 进程退出码；`-1` 表示启动失败 |
| `output` | 全量输出；超过 50KB 时**保留尾部**并加固定前缀 |
| `truncated` | 0/1，输出是否被截断 |
| `consumed_at` | NULL = 尚未回注；非空 = 已进入过 prompt |
| `started_at` / `finished_at` | 毫秒时间戳 |

一行样例（纵向）：

```
id          = job_2f8c41…
session_id  = 7f3a2c10-…
command     = pnpm test
intent      = 跑单测
status      = done
exit_code   = 0
truncated   = 0
started_at  = 1760000100000
finished_at = 1760000130000
consumed_at = NULL
```

`output` 被截断时的样子（前缀固定）：

```
…[earlier output dropped]
<最后 50KB>
```

三个容易忽略的行为：

- `saveJob` 用 `ON CONFLICT(id) DO UPDATE`，但 **SET 子句不包含 `consumed_at`**——重复落盘不会把「已回注」重置成「未回注」。
- `markJobConsumed` 带 `AND consumed_at IS NULL`，天然幂等，重复调用不会覆盖首次回注时间。
- 每次 `saveJob` 顺手删除 7 天前已消费的记录，避免表无限增长。

> **`jobs.output` 不是 `messages` 里工具结果的来源。** 工具结果在调用当时就作为 `tool` 消息写进 `messages`；`jobs` 只是后台任务完成后的副本，用途是「下次 `submit` 时注入 prompt 前缀」和「重启后补注」。连 `job_output` 工具读的也是内存里的 `JobRegistry` 或 `~/.plain-agent/sessions/<sid>/jobs/<jobId>.log`，不是这张表。
>
> 落库、队列、预算和 prompt 前缀拼装统一由 `BackgroundJobService`（`domain/src/jobs/service.ts`）负责；`PlainAgent` 只在 `submit` 时调用 `drainPromptPrefix()`，工具层只拿 `JobRegistry`。

### 9.4 任务侧：tasks / task_events / task_checkpoints

```sql
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  root_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  delegation_json TEXT,
  depth INTEGER,
  lease_owner TEXT,
  lease_until INTEGER,
  checkpoint_id TEXT,
  result_summary TEXT,
  result_ref TEXT,
  result_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_checkpoints (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  iteration INTEGER NOT NULL,
  transcript_cursor INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
```

> `verification_json` 是后加的列，建表 SQL 里没有，靠 `ensureColumn()` 用 `PRAGMA table_info` + `ALTER TABLE` 迁移——这个项目没有 schema version 表。

#### tasks 字段分组

| 分组 | 列 | 说明 |
|---|---|---|
| 身份 | `id` / `parent_id` / `root_id` / `session_id` / `depth` | 任务树；根任务 `root_id = id`，子任务 `parent_id` 指向父任务 |
| 内容 | `prompt` / `delegation_json` | `delegation` 是 `SubagentRequest`，重启后据此重建子 Agent |
| 状态机 | `status` / `attempt` / `max_attempts` / `error` | 11 种状态；`attempt` 在 claim 时 +1 |
| 租约 | `lease_owner` / `lease_until` | worker 认领；默认 60 秒，过期可被回收 |
| 恢复 | `checkpoint_id` | 指向最新 `task_checkpoints.id` |
| 结果 | `result_summary` / `result_ref` / `result_json` | summary 是 ≤500 字的投影；完整结果在 `result_json` |
| 验证 | `verification_json` | 验证策略；`mode='required'` 时完成前必须有 passed 验证 |
| 时间 | `created_at` / `started_at` / `finished_at` / `updated_at` | 毫秒时间戳 |

> `paused` 是给宿主「挂起后再续跑」用的状态。仓库自带的 orchestrator 在 turn 返回 `paused` 时会立刻循环 `resume`（此时行仍是 `running`），所以正常流水里很少看到 `paused` 落库。

`status` 的完整取值（状态机在代码里校验，不在 DB 约束里）：

```
queued | running | waiting_child | waiting_process | waiting_user
| blocked | verifying | paused | completed | failed | cancelled
```

一行样例（纵向展开，避免宽表）：

```
id             = t-9c21e8a0-4b7c-4d1e-9f20-3a5b6c7d8e9f
parent_id      = NULL
root_id        = t-9c21e8a0-4b7c-4d1e-9f20-3a5b6c7d8e9f
session_id     = 7f3a2c10-9d4e-4a6b-8c1d-2e3f4a5b6c7d
prompt         = 把站点部署到测试环境并跑冒烟测试
status         = paused
attempt        = 1
max_attempts   = 2
checkpoint_id  = ck-4d77a1e2-...
lease_owner    = NULL
lease_until    = NULL
result_summary = NULL
error          = NULL
created_at     = 1760000000000
updated_at     = 1760000120000
```

三个 JSON 列的完整格式：

`delegation_json`（子任务才有）：

```json
{
  "parentRunId": "run_01",
  "parentCallId": "call_9",
  "task": "审查依赖风险",
  "role": "reviewer",
  "tools": ["read_file", "search"],
  "config": { "maxIterations": 20, "timeout": 300000 }
}
```

`result_json`（完成时写入，结构由调用方决定）：

```json
{
  "output": "部署完成，版本 v1.4.2",
  "summary": "部署成功",
  "stats": { "iterations": 6, "toolCalls": 11, "duration": 58210 }
}
```

`verification_json`（验证策略）：

```json
{
  "mode": "required",
  "checks": [
    { "kind": "command", "name": "unit-tests", "command": "pnpm test", "timeoutMs": 120000 }
  ],
  "stopOnFailure": true
}
```

#### task_events

| 列 | 说明 |
|---|---|
| `seq` | 全局自增；同一任务内单调递增，可作增量游标 |
| `type` | 见下表 |
| `data` | 事件数据 JSON（不含 `type`，与 `events.data` 不同） |

主要事件类型：

| 阶段 | `type` |
|---|---|
| 任务生命周期 | `task-created`、`task-claimed`、`task-started`、`status-changed`、`task-completed`、`task-failed`、`task-cancelled`、`task-retry`、`completion-rejected` |
| 每轮执行 | `turn-started`、`turn-paused`、`turn-continued`、`resume-started`、`message-persisted`、`tool-call-started`、`tool-call-completed`、`checkpoint-created`、`turn-failed`、`resume-completed`、`resume-replayed`、`task-blocked` |
| 租约/恢复 | `lease-expired`、`task-recovery-started`、`task-recovery-deferred`、`task-recovery-failed`、`verification-interrupted` |
| 验证 | `verification-started`、`verification-claimed`、`verification-check-started`、`verification-check-completed`、`verification-completed`、`verification-failed`、`verification-skipped` |

一段真实的任务事件流：

```
seq | type                | data
101 | turn-started        | {"iteration":0,"checkpointId":"ck-4d77…"}
102 | message-persisted   | {"role":"user","cursor":1}
103 | tool-call-started   | {"callId":"call_1","tool":"read_file","args":{"path":"package.json"}}
104 | tool-call-completed | {"callId":"call_1","tool":"read_file","result":"{\"name\":…}"}
105 | checkpoint-created  | {"checkpointId":"ck-4d77…","iteration":1,"phase":"after_llm"}
106 | turn-paused         | {"checkpointId":"ck-4d77…","iteration":1}
```

> `message-persisted` 里的 `cursor` 统计的是**非 system 消息条数**，与 `task_checkpoints.transcript_cursor` 的算法一致，记录的是「当时的 transcript 长度」。目前它主要用于排查与追溯，恢复流程并没有拿它做强制比对。

#### task_checkpoints

一行样例：

```
id                = ck-4d77a1e2-...
task_id           = t-9c21e8a0-...
attempt           = 1
iteration         = 1
transcript_cursor = 2
summary           = LLM response persisted; tool batch pending
created_at        = 1760000005000
```

`state_json` 的完整格式：

```json
{
  "phase": "after_llm",
  "nextAction": "continue",
  "pendingChildIds": [],
  "pendingJobIds": [],
  "pendingToolCalls": [
    {
      "id": "call_1",
      "type": "function",
      "function": { "name": "read_file", "arguments": "{\"path\":\"package.json\"}" }
    }
  ]
}
```

枚举取值：

| 字段 | 取值 | 含义 |
|---|---|---|
| `phase` | `ready` / `after_llm` / `after_tools` / `paused` | 断点所处的阶段 |
| `nextAction` | `continue` / `complete` / `wait_child` / `wait_user` / `blocked` | 恢复后下一步该做什么 |

### 9.5 验证：task_verifications / task_verification_checks

```sql
CREATE TABLE IF NOT EXISTS task_verifications (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  diff_hash TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_verification_checks (
  verification_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  command TEXT,
  status TEXT NOT NULL,
  exit_code INTEGER,
  output_ref TEXT,
  output_tail TEXT,
  duration_ms INTEGER,
  error TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  PRIMARY KEY (verification_id, idx),
  FOREIGN KEY (verification_id) REFERENCES task_verifications(id) ON DELETE CASCADE
);
```

样例：

```
-- task_verifications
id                 = vf-8a12c3d4-...
task_id            = t-9c21e8a0-...
attempt            = 1
status             = passed
changed_files_json = ["src/a.ts","src/b.ts"]
diff_hash          = sha256:9f1c…
started_at         = 1760000200000
finished_at        = 1760000240000

-- task_verification_checks
verification_id | idx | name       | kind    | command  | status | exit_code | duration_ms | output_ref
vf-8a12c3d4…    | 0   | unit-tests | command | pnpm test| passed | 0         | 38210       | logs/verify-…/0.log
```

| 列 | 说明 |
|---|---|
| `output_ref` | 完整输出落盘的路径；内存与库里只留尾部 |
| `output_tail` | 最后 ≤4000 字符，用于直接展示 |
| `status`（验证） | `running` / `passed` / `failed` / `interrupted` |
| `status`（检查项） | `pending` / `running` / `passed` / `failed` / `skipped` / `interrupted` |

> `mode='required'` 的任务，`completed` 之前必须存在同一 `attempt` 的 `status='passed'` 验证；`updateAttemptStatus()` 里会拦一次，拦下时写 `completion-rejected` 事件。

### 9.6 一次任务到底写了哪些行

同一条链路在库里通过 id 串起来：

```
sessions  7f3a2c10-…
  ├─ messages           1..8          （4 条消息 × 会话/任务两个视图）
  ├─ events             17..29        （每个 AgentEvent 一行）
  ├─ jobs               job_2f8c41-…
  └─ tasks              t-9c21e8a0-…
       ├─ task_events        101..106
       ├─ task_checkpoints   ck-4d77a1e2-…
       └─ task_verifications vf-8a12c3d4-…
            └─ task_verification_checks (vf-8a12c3d4-…, idx=0)
```

写入时机：

| 时刻 | 表 | 写什么 |
|---|---|---|
| 会话第一次写入 | `sessions` | `INSERT OR IGNORE`（title = `Untitled`） |
| 每条新消息 | `messages` ×2、`sessions.updated_at` | 会话视图 + 任务视图 |
| 每个事件 | `events` | 完整事件 JSON（`text_delta` 除外） |
| 压缩触发 / 锚点更新 | `conversation_anchors` | UPSERT `state_json` + 覆盖区间（版本 CAS） |
| LLM 返回、工具未跑 | `task_checkpoints` + `tasks.checkpoint_id` + `task_events` | 同一事务：插断点、挪指针、记 `checkpoint-created` |
| 工具开始/结束 | `task_events` | `tool-call-started` / `tool-call-completed` |
| turn 返回 paused | `task_events` | `turn-paused`；编排器随后循环 `resume` 并记 `turn-continued`（此时 `tasks.status` 仍是 `running`） |
| 后台任务完成 | `jobs` | UPSERT 结果 + 清理 7 天前已消费记录 |
| 验证 | `task_verifications` + `task_verification_checks` + `task_events` | 开始、逐项完成、结论 |
| 任务完成 | `tasks` + `task_events` | 状态/结果/释放租约 + `status-changed`、`task-completed` |

### 9.7 事务、租约与幂等

**事务**：认领、状态迁移、断点提交、验证开始/结束都用 `BEGIN IMMEDIATE`，避免并发 worker 读到中间态。

**租约**：`lease_owner` + `lease_until`（默认 60 秒）。认领、结束 attempt、断点提交、验证这些可能被并发 worker 争抢的 UPDATE，都带守卫条件：

```sql
UPDATE tasks
SET ...
WHERE id = ? AND status = 'running' AND lease_owner = ? AND attempt = ? AND lease_until > ?
```

一个「过期 worker」的写入会匹配 0 行并返回 false，从而不会覆盖新一轮 attempt 的结果。租约过期后 `recoverExpiredTasks()` 负责回收：

- `running` 且还有重试次数 → `queued`；
- 次数耗尽 → `failed`；
- `verifying` → 只释放租约，把 running 的检查项和验证记录标成 `interrupted`，不消耗 attempt。

**断点提交是一个事务**（[tasks/sqlite.ts:763-820](../domain/src/tasks/sqlite.ts#L763-L820)）：插入 checkpoint、更新 `tasks.checkpoint_id`、插入事件，三者要么都成功要么都回滚。并且带 `attempt + lease` 守卫，旧 worker 提交不了新 attempt 的断点。

**幂等**的三处典型：

| 操作 | 幂等手段 |
|---|---|
| `markJobConsumed` | `WHERE consumed_at IS NULL` |
| `saveJob` 重复落盘 | `ON CONFLICT` 的 SET 不含 `consumed_at` |
| `beginVerification` 重复调用 | 已有 `running`/`interrupted` 记录时直接返回它 |

**没有做的**：代码没有显式设置 `journal_mode`，也没建 schema version 表；迁移靠 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN`，只支持「加列」这种兼容变更。

### 9.8 查询示例与清理

```sql
-- 1. 会话历史（不含任务副本）
SELECT role, content, tool_call_id
FROM messages
WHERE session_id = ? AND task_id IS NULL
ORDER BY id;

-- 2. 某任务的 transcript
SELECT id, role, content
FROM messages
WHERE session_id = ? AND task_id = ?
ORDER BY id;

-- 3. 待回注的后台任务
SELECT id, command, exit_code, length(output) AS bytes
FROM jobs
WHERE session_id = ? AND consumed_at IS NULL
ORDER BY finished_at;

-- 4. 最新恢复点
SELECT id, iteration, transcript_cursor, state_json
FROM task_checkpoints
WHERE task_id = ?
ORDER BY created_at DESC
LIMIT 1;

-- 5. 从游标之后回放任务事件
SELECT seq, type, data
FROM task_events
WHERE task_id = ? AND seq > ?
ORDER BY seq;

-- 6. 待认领任务（含租约过期）
SELECT id, attempt, lease_until
FROM tasks
WHERE status = 'queued'
   OR (status IN ('queued', 'running') AND lease_until IS NOT NULL AND lease_until <= ?)
ORDER BY created_at
LIMIT 1;
```

清理策略：

- `jobs`：已消费满 7 天的记录在每次 `saveJob` 时顺带删除；
- 删除会话：`ON DELETE CASCADE` 清掉 messages / events / jobs；任务及其子表由 `deleteTasksBySession()` 显式删；
- `messages` / `events` / `task_events` / `task_checkpoints` **没有内置保留期**；压缩只影响「发给模型的副本」，不会删库里的行。要控体积，得自己做归档或按会话删除。

## 10. 工作记忆：持久化摘要 + 受保护的证据

```
messages（原始，append-only，永不删）
   │  covered_to = C
   ├──────────────► conversation_anchors（state_json + 覆盖区间 + version）
   │
   └── tail = nonSystem[C ..]
                    │
                    ▼
send = [system] + [工作记忆 system 消息] + tail
```

**规则**：

- 锚点分两层：**叙事层**（意图/改动/决策/下一步，可摘要）和**证据层**（错误栈、失败测试、关键数字、文件路径、行号、日志 handle，不可改写）。
- `submit` / `runTurn` 先读持久化锚点，发送上下文只包含 `system + 锚点 + 未覆盖的 tail`，已覆盖的原始消息不再发送。
- 只有 tail 重新变长时，才把 `covered_to .. target` 的 **delta** 交给 LLM 更新锚点；不是每次 turn 重摘全量历史。
- 原始 `fullMessages` 永不删；锚点只是派生状态，删除后可从原始消息重建。

### 10.1 持久化格式

```sql
CREATE TABLE IF NOT EXISTS conversation_anchors (
  scope_key       TEXT PRIMARY KEY,   -- 'session:<sid>' | 'task:<sid>:<tid>'
  session_id      TEXT NOT NULL,
  task_id         TEXT,
  version         INTEGER NOT NULL,   -- 每次更新 +1，CAS 用
  covered_from    INTEGER NOT NULL DEFAULT 0,
  covered_to      INTEGER NOT NULL,   -- 已覆盖的非 system 消息条数
  covered_last_id INTEGER,
  covered_hash    TEXT,               -- 最后一条被覆盖消息的 hash，用于校验
  state_json      TEXT NOT NULL,      -- ConversationAnchor
  tokens_before   INTEGER,
  tokens_after    INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);
```

`AnchorSnapshot` 的语义：

| 字段 | 含义 |
|---|---|
| `version` | 单调递增；SQLite 用 `WHERE excluded.version > version` 防旧 worker 覆盖 |
| `coverage.from/to` | 覆盖 `nonSystem[from .. to)`；当前 from 恒为 0 |
| `coverage.lastHash` | 最后一条被覆盖消息的内容 hash；重启校验，防止 transcript 被截断/改写 |
| `state` | 结构化工作记忆（intent/changes/decisions/excluded/evidence/nextSteps） |

### 10.2 三层怎么配合

| 层 | 动作 | 调 LLM | 说明 |
|---|---|---|---|
| L1 | 截断 tail 里的超长工具输出 | 否 | 错误输出不按普通内容截断，换成**证据信封**（signature + 位置 + 首尾 + `call_id`） |
| L2 | 只摘要 `delta`，`updateAnchor` 追加到旧状态 | 是（1 次） | 首次压缩才 `createAnchor`；之后都是增量 |
| L3 | `compactAnchor`：截断改动/决策/证据条数 | 否 | 只压结构，**绝不丢 evidence** |

`prepareContext()` 是统一入口：读锚点 → 拼 send → 分诊 → L1 → delta/L2 → L3 → 返回 `{ send, anchor, level, tokensBefore/After }`。Agent 负责把返回的锚点落库。

### 10.3 证据抽取规则

`evidence.ts` 做确定性抽取（不靠 LLM 复述）：

| 类型 | 识别 | 保留 |
|---|---|---|
| 异常/栈 | `TypeError`、`Traceback`、`panic:`、`at file:line:col` | 签名、首尾原文、首末帧、文件/行号 |
| 失败测试 | `FAILED`、`3 failed`、`✗`、`●` | 测试名、失败数、expected/actual |
| 工具错误 | `exit code != 0`、`Error:` | 命令、退出码、`call_id`/`job_id` |
| 关键数字 | expected/actual、失败数、耗时 | 结构化 `{label,value}` |
| 原始 handle | `call_id`、`job_id`、spill 文件 | 渲染为「完整输出: …」 |

- 短证据（≤40 行且 ≤4KB）：`verbatim` 原文逐字保留。
- 长证据：`excerpt.head`（前 20 行）+ `excerpt.tail`（后 40 行）+ `frames` + `numbers` + `rawRef`。
- 指纹去重：同一错误重复出现只留一条，`occurrences` 计数。
- 渲染进锚点的「⚠️ 未解决的错误（原文，勿改写）」区；`excludedApproaches` 通过 `evidenceIds` 引用证据。

### 10.4 回捞完整结果

历史管理开启时（默认），`PlainAgent` 会自动注册两个只读工具（[agent.ts:156-163](../domain/src/agent.ts#L156-L163)）：

| 工具 | 作用 | 返回 |
|---|---|---|
| `lookup_history` | 按 `call_id`（推荐）或 `tool_name` 找被截断的输出 | **完整 `content`**，默认最多 3 条 |
| `search_history` | 在完整历史里按关键词搜任意角色 | 每条只给 300 字预览，用来定位 |

- `lookup_history` 优先按 `tool_call_id` 精确配对；旧数据缺 `tool_call_id` 时，才回退到「前一条 assistant 恰好只有一个调用」的启发式。
- 回捞结果会通过 `ctx.exemptToolResult` **豁免一次 L1 截断**，所以当轮能保住全文；豁免只生效一次。
- bash 前台溢出另有 spill 文件路径（content 里会写），后台任务用 `job_output`。

### 10.5 重启与校验

- 每次 turn 从存储读锚点；`covered_to > 当前非 system 消息数` 或 `lastHash` 不匹配 → 判定失效，删除并重建。
- `saveAnchor` 带版本 CAS；并发写入时旧版本被拒绝，不会覆盖新状态。
- 存储后端没实现锚点方法时，退化为原来的「每次全量摘要」行为。

---

## 11. 事件流：把循环变成可观察的

`AgentEvent` 一共 18 种（[types.ts:37-56](../domain/src/types.ts#L37-L56)），可以分五组：

| 分组 | 事件 | 用途 |
|---|---|---|
| 生命周期 | `task-start`、`task-end` | 适配层建/销毁 UI 状态 |
| 模型 | `iteration`、`thinking`、`text_delta`、`assistant`、`done` | 流式渲染、进度提示 |
| 工具 | `tool_start`、`tool_result` | 工具卡片；`callId` 用于配对并发调用 |
| 系统 | `user`、`error`、`stopped`、`compression`、`session-warning` | 状态与健康度 |
| 扩展 | `interaction`、`subagent-*` | 人机问答、子 Agent 进度 |

两个设计原则：

1. **可配对**：工具事件带 `callId`。同一轮多个工具并发时，UI 必须按 id 配对，不能靠「先来后到」——否则卡片会串。
2. **可丢弃**：`text_delta` **不持久化**（量太大，且最终 `assistant` 消息可还原全文）。其余事件都落库，用于审计和恢复。

事件发射发生在业务动作的**两侧**：`tool_start` 在 handler 调用前，`tool_result` 在执行后。中间如果进程挂了，库里就只剩一条 `tool_start`——这正是恢复逻辑判断「结果未知」的依据。

---

## 12. 循环之外的三种「输入」

纯循环只认识 `messages`，但真实 Agent 的世界是异步的。plain-agent 用三种方式把外部事件「翻译」成消息或新的循环：

```
① 后台任务（bash 的 & 模式）
   bash 启动 ─► JobRegistry ─(完成)─► BackgroundJobService ─► jobs 表 + 待注入队列
                                           │
   下一次 submit ─► 注入为 prompt 前缀（单条 ≤2000 字、总量 ≤8000 字）─► 模型看到结果
                                           └ 重启后从 storage.loadPendingJobs 补队列

② 子 Agent
   spawn_subagent 工具 ─► 新 PlainAgent + 新 messages ─► 独立跑一个循环
                                           │
                                   结果作为普通 tool 消息返回父循环

③ 人机交互（ask_question）
   工具发 interaction 事件 ─► 适配层弹窗 ─► 用户回答作为工具返回值 ─► 当前循环继续
```

共同点：**外部世界从不直接改 `messages`**，一律通过「工具返回值」或「下次任务的 prompt 前缀」进入上下文。这保证消息流的单一写入者，避免并发写导致的顺序错乱。

---

## 13. 设计权衡

| 决策 | 备选方案 | 为什么选它 | 代价 |
|---|---|---|---|
| 命令式 `while` | 递归 / 图编排 / 状态机 | 直观、易调试、栈不会爆 | 复杂分支要靠 `if` 堆，不如状态机清晰 |
| 每轮发全量 `messages` | 服务端会话 / 增量 | 兼容任何 OpenAI 风格接口，服务端无状态 | token 随轮数线性增长，必须配压缩 |
| 工具结果作为 `tool` 消息 | 拼进 system / user | 协议原生支持，模型能对应到具体调用 | 必须维护 id 一一对应 |
| 工具错误转字符串 | 抛异常终止 | 模型能自愈，一次失败不毁掉整个任务 | 需要防止模型无限重试同一错误 |
| 批内并发 | 全串行 | 只读工具占多数，并发显著降延迟 | 需要 `readonly/concurrent` 元数据，标错会有竞态 |
| 事件驱动 | 直接返回进度对象 | UI/存储/日志解耦，多适配器复用 | 事件顺序与持久化时序需要小心处理 |
| 循环 150 轮上限 | 不限 / 时间上限 | 简单、可预测 | 长任务需要额外做 turn 切片与恢复 |
| 压缩发送副本 | 原地裁剪历史 | 不丢审计与回捞能力 | 内存里保留两份，需要缓存管理 |

---

## 14. 最小可运行实现（约 60 行）

把工程约束全部去掉，核心就这么大。先用它跑通，再逐项加回「并发 / 取消 / 恢复 / 压缩 / 事件」。

```ts
type Msg =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
interface Tool { name: string; run(args: any): Promise<string> }

async function runAgent(task: string, tools: Tool[], maxSteps = 20): Promise<string> {
  const messages: Msg[] = [
    { role: 'system', content: '你是一个会使用工具的助手。' },
    { role: 'user', content: task },
  ];

  for (let step = 0; step < maxSteps; step++) {
    // 1. 想：这一轮模型要做什么？
    const reply = await callModel(messages, tools);
    messages.push({ role: 'assistant', content: reply.content, tool_calls: reply.tool_calls });

    // 2. 说完了：没有工具调用就是最终答案
    if (!reply.tool_calls?.length) return reply.content ?? '';

    // 3. 做 + 看：执行并回填，错误也要回填
    for (const call of reply.tool_calls) {
      let result: string;
      try {
        const tool = tools.find(t => t.name === call.function.name);
        if (!tool) throw new Error(`unknown tool: ${call.function.name}`);
        result = await tool.run(JSON.parse(call.function.arguments));
      } catch (e) {
        result = `tool failed: ${(e as Error).message}`;
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: result });
    }
  }

  // 4. 保险丝
  throw new Error(`agent exceeded ${maxSteps} steps`);
}
```

生产实现多出来的部分，对应关系如下：

| 生产特性 | 解决什么 | 对应源码 |
|---|---|---|
| 流式 + 累加器 | 首字延迟、SSE 分片 | `llm.ts` |
| 批次规划 | 延迟 vs 副作用顺序 | `loop.ts:18-44` |
| AbortSignal | 用户取消 | `loop.ts:113/217/356` |
| checkpoint / resume | 崩溃恢复 | `agent.ts:306-401` |
| 压缩 | 长会话 token 爆炸 | `history-manager.ts` |
| 事件 | UI 渲染、审计 | `types.ts:37-56` |

---

## 15. 自检清单

做自己的 Agent 时，逐条对照：

| # | 问题 | 缺失时的症状 |
|---|---|---|
| 1 | 每个 `tool_call` 都有对应 `tool` 消息吗（含失败/取消）？ | 随机 400，历史损坏 |
| 2 | 工具错误被捕获并转成字符串了吗？ | 一个工具报错，整个任务崩 |
| 3 | 工具结果按 `tool_calls` 原顺序写入吗？ | 并发时结果错位，模型张冠李戴 |
| 4 | 有迭代上限吗？ | 模型抽风 → 无限调用 → 账单爆炸 |
| 5 | 取消信号在长耗时工具里被检查吗？ | 点了停止没反应 |
| 6 | 中断后会补齐 `[已取消]` 吗？ | 取消一次之后，后续所有请求都 400 |
| 7 | 压缩只改发送副本吗？ | 历史被裁掉，无法追溯/回捞 |
| 8 | 有 checkpoint 吗？崩了能续吗？ | 长任务永远从头开始 |
| 9 | unsafe 工具崩溃后会阻塞而不是重试吗？ | 重复发请求 / 重复写文件 |
| 10 | 事件带 `callId` 吗？ | 并发工具卡片串台 |
| 11 | 有 `text_delta` 之类的海量事件落库吗？ | 存储迅速膨胀 |
| 12 | 模型返回「content + tool_calls」时，content 保留了吗？ | 丢失模型的推理说明 |

---

## 16. 附录

### 16.1 源码地图

| 关注点 | 位置 |
|---|---|
| 主循环 | [loop.ts:78-306](../domain/src/loop.ts#L78-L306) |
| 批次规划 | [loop.ts:18-44](../domain/src/loop.ts#L18-L44) |
| 单工具执行 | [loop.ts:311-385](../domain/src/loop.ts#L311-L385) |
| `submit` / 压缩 / 落库 | [agent.ts:430-625](../domain/src/agent.ts#L430-L625) |
| 有界 turn | [agent.ts:306-328](../domain/src/agent.ts#L306-L328) |
| `resume` | [agent.ts:333-401](../domain/src/agent.ts#L333-L401) |
| 重放决策 | [agent.ts:1017-1077](../domain/src/agent.ts#L1017-L1077) |
| 流式调用 | [llm.ts:136-207](../domain/src/llm.ts#L136-L207) |
| tool_calls 累加器 | [llm.ts:212-256](../domain/src/llm.ts#L212-L256) |
| 事件类型 | [types.ts:37-56](../domain/src/types.ts#L37-L56) |
| 压缩三层 | [history-manager.ts:427-492](../domain/src/history-manager.ts#L427-L492) |
| 工作记忆结构 | [anchor.ts](../domain/src/anchor.ts) |
| 错误证据抽取 | [evidence.ts](../domain/src/evidence.ts) |
| 后台任务结果服务 | [jobs/service.ts](../domain/src/jobs/service.ts) |
| 增量上下文准备 | [history-manager.ts](../domain/src/history-manager.ts)（`prepareContext`） |
| 历史回捞工具 | [history-lookup.ts:15-130](../domain/src/tools/history-lookup.ts#L15-L130) |
| 会话侧建表 / 迁移 | [storage/sqlite.ts:38-119](../domain/src/storage/sqlite.ts#L38-L119) |
| 任务侧建表 | [tasks/sqlite.ts:28-126](../domain/src/tasks/sqlite.ts#L28-L126) |
| 断点结构 | [tasks/checkpoints.ts:11-27](../domain/src/tasks/checkpoints.ts#L11-L27) |
| 任务状态取值 | [tasks/types.ts:4-15](../domain/src/tasks/types.ts#L4-L15) |

### 16.2 术语表

| 术语 | 含义 |
|---|---|
| 迭代（iteration） | 循环的一次「模型调用 + 工具执行」往返 |
| turn | 一次有界的执行片（`runTurn` 默认最多 10 轮），结束于 completed/paused/failed |
| tool_call | 模型请求调用工具的指令，含 `id`、`name`、JSON 参数字符串 |
| transcript | 持久化的消息流水，可按 cursor 校验完整性 |
| checkpoint | 边界处的状态快照，用于崩溃恢复 |
| 租约（lease） | worker 对任务的独占期（默认 60 秒），过期后可被其他 worker 回收 |
| attempt | 第几次执行尝试；认领时 +1，超过 `max_attempts` 判失败 |
| 重放（replay） | 恢复时重新执行未完成的工具调用 |
| Anchor | 第二层压缩产出的结构化状态快照，替代旧对话 |
| SSE | Server-Sent Events，流式模型返回的传输格式 |

### 16.3 可编辑图源（Mermaid）

```mermaid
flowchart TD
  A["submit(task)"] --> B["组装 messagesToSend<br/>压缩 / 技能目录 / 会话偏好"]
  B --> C["agentLoop：追加 user 消息"]
  C --> D{"signal.aborted ?"}
  D -- 是 --> S1["emit stopped<br/>return stopped"]
  D -- 否 --> E["iteration++；emit iteration / thinking"]
  E --> F["streamLLM：SSE 逐块读取<br/>text_delta + ToolCallAccumulator"]
  F --> G{"有 tool_calls ?"}
  G -- 否 --> S2["emit assistant + done<br/>return completed"]
  G -- 是 --> H["push assistant<br/>onBoundary(after_llm)"]
  H --> I["planBatches：连续只读→并发批<br/>其余→独占批"]
  I --> J["逐批执行 Promise.all<br/>批间串行，批前查 aborted"]
  J --> K["按原顺序回填 tool 消息<br/>未执行补「已取消」"]
  K --> L["onBoundary(after_tools)"]
  L --> D
```

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户/适配器
  participant A as PlainAgent
  participant L as agentLoop
  participant M as LLM
  participant T as 工具

  U->>A: submit("读取 package.json")
  A->>L: agentLoop(task, messagesToSend, ctx, tools)
  loop 迭代 1
    L->>M: streamLLM(messages, toolSchemas)
    M-->>L: text_delta + tool_calls[read_file]
    L->>T: handler({"path":"package.json"})
    T-->>L: tool_result
  end
  loop 迭代 2
    L->>M: streamLLM(messages)
    M-->>L: 纯文本最终回答
  end
  L-->>A: { result, stopReason: "completed" }
  A-->>U: done 事件 + 结果
```

```mermaid
stateDiagram-v2
  [*] --> Running: submit / runTurn
  Running --> Streaming: 进入第 i 轮
  Streaming --> AfterLLM: 收到完整响应
  AfterLLM --> Tools: 有 tool_calls
  AfterLLM --> Completed: 无 tool_calls
  Tools --> AfterTools: 结果回填完毕
  AfterTools --> Streaming: 下一轮
  Streaming --> Stopped: AbortError
  Tools --> Stopped: aborted
  Running --> Paused: 预算用尽
  AfterLLM --> Crashed: 进程崩溃
  AfterTools --> Crashed: 进程崩溃
  Crashed --> Resume: resume(taskId)
  Resume --> Tools: 重放未完成调用
  Resume --> Completed: after_llm + complete
  Completed --> [*]
  Stopped --> [*]
  Paused --> [*]
```

### 16.4 参考

- ReAct: Yao et al., *ReAct: Synergizing Reasoning and Acting in Language Models*
- OpenAI Chat Completions / Tool Calls 协议
- plain-agent 内部实现（本仓库 `domain/src`）

### 16.5 延伸阅读

- [取消机制详解](cancellation-guide.md)
- [事件系统设计](event-system-design.md)
- [三层压缩](three-layer-compression.md)
- [历史管理](history-management.md)
- [子 Agent 架构](subagent-architecture.md)
- [长任务持久化方案](long-task-persistence-code-plan.md)
