# 手机远程操控：架构与决策记录

> 状态：架构定稿，待实施。
> 范围：手机 PWA ↔ 公网中继 ↔ 本机 bridge（驱动 plain-agent）。
> 方法：`architecture-decision` + `distributed-systems`（决策记录含反选论证、撤销条件与验证方式）。

## 1. 结论摘要

| 项 | 结论 |
|---|---|
| 接入形态 | **局域网直连**：手机浏览器直接说 `server` 的 HTTP + SSE，不起 bridge、不起中继 |
| 传输 | HTTP/SSE（就是 server 现有 API）；`PeerTransport` / `Rendezvous` 两处插槽保留待用 |
| 配对 | 手机手填 `http://<内网 IP>:<port>/`，无发现机制、无 TLS |
| 一致性 | AP + `seq` 最终一致（不追求每轮强一致），配套 `reset` 重载路径 |
| 会话归属 | 共用同一 SQLite + 提交前乐观并发检查，**单会话单写者** |
| 审批 | 工具层包装 gate（不改 domain 的 `permissionMode`），默认只拦 `bash` / `job_kill` |

### 修订记录

| 日期 | 变更 | 影响 |
|---|---|---|
| 2026-12-01 | v1 从「公网中继 + bridge 转发」改为「局域网直连」 | 取代 D1、D2；新增 D6 |

改直连之后发现一个更大的简化：**原方案的 L1/L2 协议、bridge、relay 三者全都不需要了**。因为 `server` 现有的 HTTP API 就是那套语义的完整表达 —— 会话、提交、SSE 事件流（带 `since` 续传）、交互（`/interact`）、停止、压缩，一个不缺。再套一层 ws 协议等于把同一件事写两遍。

这也意味着**以后加公网中继时，正确做法不是补一套自定义 ws 协议，而是给这份 HTTP 加隧道**（Cloudflare Tunnel / 自建反向隧道 / Tailscale Funnel），手机端代码一行不改。这比原设计更省，且中继退化成纯传输设施。


---

## 2. 现场核查（事实，带出处）

写这份架构前先确认了代码现状，以下都是**已读到的**，不是推测：

| # | 事实 | 出处 |
|---|---|---|
| F1 | 存在两条执行路径：`submit()` 与 `runTurn() → executeTaskTurn()` | `domain/src/agent.ts:422` / `:262` / `:846` |
| F2 | CLI 与桌面端走 `TaskOrchestrator`（`runTask` 注入），server 走 `RuntimeHost.run → submit` | `desktop/src/main/agent-service.ts:131`、`server/src/manager.ts:45` |
| F3 | `RuntimeHost` 已提供 `run` / `subscribe` / `getOrCreateAgent` / `ensureSession` | `domain/src/runtime/host.ts:192` / `:243` / `:133` / `:141` |
| F4 | SSE 是「先订阅再重放、中间无 await」，因此不漏不重 | `server/src/app.ts:183` 附近注释与实现 |
| F5 | `/stream` 在会话未实例化时返回 404 `session not running` | `server/src/app.ts:157` |
| F6 | 事件已带 `traceId` / `seq`（`stampEvent` 补齐） | `domain/src/runtime/event-meta.ts` |
| F7 | `interaction` 是进程级单例，重放时用 `hasPendingInteraction` 过滤已回答项 | `domain/src/interactions.ts`、`server/src/app.ts:46` |
| F8 | `checkPermission` 的 `ask` 分支是 TODO，直接 `return false` | `domain/src/agent.ts`（`checkPermission`） |
| F9 | 会话库按 cwd 派生 key，CLI/server/桌面共用同一目录 | `cli/src/cli.tsx:92`、`server/src/index.ts:71` |
| F10 | 写边界由 `PathGuard` + `WORKSPACE` 控制，已支持指到子包 | `cli/src/cli.tsx`、`server/src/index.ts` |

**F1 是这套架构的出发点**：如果只把远程层接到 `submit`，那么手机上看到的行为和 CLI 里看到的行为就不是一套东西。所以执行侧必须是一个可替换的接缝，而不是写死某一个调用。

---

## 3. 决策记录

### D1：bridge 怎么接进 agent？

> **已被 D6 取代**：v1 采用局域网直连，不存在 bridge 进程。以下保留作为"未来加中继时"的备查记录。

**决策点**：远程层用哪种方式驱动 plain-agent。

| 候选 | 优势 | 劣势 |
|---|---|---|
| A. bridge 直接挂 `RuntimeHost` | 少一跳；不依赖 HTTP 契约 | 需重写会话/排队/重放/交互过滤，约 900 行；F4 那种"订阅与重放之间无缝"极易写错 |
| B. bridge 进程内起 `server`，做 ws ↔ HTTP/SSE 转发 | 复用已实现的 seq/重放/排队/交互过滤；约 250 行 | 多一跳 loopback；依赖 server 路由契约；`/stream` 在未实例化时 404（F5）需补 `/attach` |
| C. PTY 包住 CLI | 零改动 | Ink 是 ANSI 光标重绘，手机竖屏不可读；拿不到结构化事件，审批无从谈起 |

**选择：B。**
**反选论证**：不选 A，是因为它要重新实现 F4 这类**已经调对的时序细节**——"订阅与重放之间不能有 await"这种约束，写第二遍大概率写错，而错了表现为偶发丢事件，最难查。不选 C，是因为它拿不到 `AgentEvent`，而手机端整个 UI 都建立在事件流上（工具卡、验证卡、审批卡）。
**接受的代价**：多一跳（实测目标 p99 < 10ms）；bridge 与 server 的路由表耦合；需要给 server 加一个 `/attach` 端点（约 8 行），因为 F5。
**可逆性**：可逆 —— 换 `AgentBackend` 实现即可，L2 协议不变。
**撤销条件**：loopback HTTP p99 > 10ms，或需要直接驱动 `TaskOrchestrator` 的持久化任务语义。
**验证**：同一会话分别经 `HttpAgentBackend` 和 `HostAgentBackend` 各跑一轮，逐帧比对 `evt` 序列的 `seq`/`type` 是否一致。

---

### D2：传输与配对

> **已被 D6 取代**：v1 只做局域网直连 + 手填 IP，中继留待后续。

**决策点**：手机与 PC 如何找到对方。

| 候选 | 优势 | 劣势 |
|---|---|---|
| A. 公网 ws 中继（双方主动外连） | 任意网络可用；不开入站端口；手机零配置 | 多一个部署单元 + TLS；中继挂了两端都不可用 |
| B. 只做直连（Tailscale / 内网） | 无第三方；延迟最低 | 手机要装并登录 Tailscale；换网络就断 |
| C. 插槽化，v1 只实现 A | 先满足主场景，B 后补不改协议 | 需要一开始就把 transport 抽出来 |

**选择：C（v1 落地 A）。**
**反选论证**：不选 B 单做，因为它把"可用"绑在用户每台设备都装好组网工具上，不满足"随时在手机上发指令"的主目标；不选"A 硬编码"，因为中继机器是要过期的，一旦要换直连，硬编码就得动执行层。
**接受的代价**：多一个常驻服务（relay）和一张证书。
**可逆性**：可逆（换 transport 实现）。
**撤销条件**：中继不可维护，或手机端直连体验显著更好。
**验证**：切到 `DirectPeerTransport` 后，`seq`/`cid`/`rid` 行为不变（同一套自动化用例跑两遍）。

---

### D3：会话归属与并发写

**决策点**：bridge 与 CLI/桌面共用会话库时，如何避免互相覆盖。

| 候选 | 优势 | 劣势 |
|---|---|---|
| A. 共享库 + 提交前乐观并发检查 | 手机开的会话回 CLI 能继续；零侵入 | 检查与写入之间有窗口；冲突时要用户重开 |
| B. bridge 独立库 | 零冲突 | 手机与 CLI 会话割裂，丢掉最主要的体验 |
| C. 租约表（session lease + 心跳） | 真正互斥 | 要改 CLI 和桌面端一起抢租约，为一个用户场景过度设计 |

**选择：A。**
**反选论证**：不选 B —— "手机上下指令、回家在终端接着聊"是这个功能的核心价值之一，B 直接砍掉它；不选 C —— 它解决的是"高频并发写"问题，而当前场景是**一个人**在切换设备，冲突窗口是秒级，加一套租约（含续期、抢锁、失效清理）换不来对应的收益，属于典型的 YAGNI（见 §8）。
**接受的代价**：冲突时 submit 返回 `stale_session`，用户需重新打开会话；检测是 best-effort。
**可逆性**：可回退（A → C 是纯新增，不需要迁移数据）。
**撤销条件**：出现真实的多端高频并发驱动需求。
**验证**：并发用例——两个进程同时 submit 同一会话，断言后到者收到 `stale_session` 且数据库未被截断。

---

### D4：审批落在哪一层

**决策点**：危险命令的确认在哪里拦。

| 候选 | 优势 | 劣势 |
|---|---|---|
| A. 工具层包装（`gate` 包 `handler`） | 不改 domain；能拿到 `ctx.emitEvent`；可配粒度 | 审批弹窗出现在 `tool_start` 之后 |
| B. 用 domain 的 `permissionMode: 'ask'` | 语义正统 | 该分支是 TODO（F8），等于重写权限系统，且只能返回 boolean，无法承载"等待手机回答" |
| C. `trust` 全放行 | 零成本 | 远程无人值守放行 `bash`，不可接受 |

**选择：A。**
**反选论证**：B 看起来最干净，但 F8 说明它现在只会 `return false`；要把它改成异步等待，等于在 domain 里新建一套审批协议，而工具层包装用 120 行就能做到，且与 `interaction` 事件天然一致（F7 的重放过滤可以直接复用）。C 不讨论：远程 + 写权限 + 无审批 = 一次误操作就可能清库。
**接受的代价**：`tool_start` 先于审批事件到达，手机端 UI 需要容忍这个顺序（把工具卡先渲染成"待批准"）。
**可逆性**：可逆（gate 是包装层，去掉即恢复）。
**撤销条件**：domain 实现了真正的异步 `permissionCheck`。
**验证**：危险命令用例——`bash rm -rf` 被 gate 拦下、拒绝后 agent 收到 `[需要审批但未获批准]`、超时按拒绝、断线按拒绝。

---

### D5：一致性模型

**决策点**：手机端状态与 PC 端事件流如何保持一致。

| 候选 | 优势 | 劣势 |
|---|---|---|
| A. AP + `seq` 增量续传 | 弱网可用；流量与事件数成正比 | 客户端要维护水位；需要 `reset` 兜底 |
| B. CP：每次 attach 全量同步 | 实现简单，状态必然正确 | 每轮传全量事件，弱网下延迟与流量不可接受 |

**选择：A。**
**反选论证**：B 在"手机切后台再切回来"这个高频动作上会反复拉全量，事件多的会话一次就是几百 KB；而 A 的补偿路径（`reset` → 重载 `/messages`）已经把不一致收敛掉。
**接受的代价**：`seq` 水位是客户端状态，坏了要能自愈 —— 因此 `reset` 是**必做项**，不是可选优化。
**可逆性**：可逆。
**撤销条件**：出现无法用重载修复的状态错乱。
**验证**：断网/重连用例——断线 30s 期间产生 N 个事件，重连后手机端最终渲染结果与"全程在线"一致。

---

### D6（修订）：v1 的传输形态

**决策点**：局域网直连时，手机和 `server` 之间用什么协议。

| 候选 | 优势 | 劣势 |
|---|---|---|
| A. 自建 ws 协议 + bridge 中转 | 与"未来接中继"同构 | 要把 server 已有的会话 / SSE / 交互语义重新封装一遍；手机和本地 CLI 走两套代码；约 900 行 |
| B. 直接复用 server 的 HTTP + SSE | 零新增协议；同源无 CORS；`EventSource`/`fetch` 原生支持；未来中继可用通用隧道 | 命令与事件是两条连接（POST + SSE）；EventSource 不能自定义 header，token 只能走 query |
| C. WebTransport / gRPC-web | 双向、多路复用 | 需要额外服务端支持；手机浏览器支持面窄；单会话场景用不上 |

**选择：B。**

**反选论证**：不选 A —— 那是"为未来接中继"提前付出的一次性成本，而未来的中继用通用隧道（Cloudflare Tunnel / 反向代理）就够了，根本不需要自定义协议，这笔成本换不来当期收益（YAGNI）。不选 C —— 它买的是多路复用，而手机同一时刻只看一个会话，用不上。

**接受的代价**：
- SSE 的 token 只能放 query，可能进访问日志 → 局域网自用可接受；公网必须 TLS 且关访问日志。
- 命令与事件分属两条连接 → 用 `cid` 幂等 + `attach` 取水位来兜底。

**可逆性**：可逆 —— HTTP 契约不变，换传输只换客户端连接方式。
**撤销条件**：出现 HTTP 表达不了的双向需求（例如真正的中途插话）。
**验证**：`server/test/smoke-remote.mjs` 已覆盖鉴权、`/attach`、SSE 头、未实例化 404 语义、日志不回显 token。

---

## 4. 架构：三个接缝

> **直连模式下这三处接缝不参与运行。** 手机直接说 `server` 的 HTTP，`AgentBackend` 塌缩成
> "一个 HTTP 客户端"，`Rendezvous` 与 `PeerTransport` 都没有实例。保留这层抽象是为了
> 将来加中继、或把执行路径换成 `runTurn` 时有位置可插，而不是现在就写三套实现。

```
现在（直连）

手机浏览器 ──HTTP + SSE──▶ server ──▶ RuntimeHost ──▶ PlainAgent

将来（加中继）

手机 ──L2──▶ [B: Rendezvous] ──L1──▶ [A: PeerTransport] ──L2──▶ [C: AgentBackend] ──▶ RuntimeHost
```

三接缝的划分理由：**传输怎么走、谁跟谁配对、拿什么执行**会独立变化。合成一个接口，换任一项都要动其他两项。

### A. `PeerTransport`（bridge 侧网络能力）

```ts
export interface PeerTransport {
  readonly kind: string;
  readonly state: 'idle' | 'connecting' | 'online' | 'offline';
  connect(): void;
  send(envelope: Envelope): boolean;   // false = 发不出去，上层走 outbox
  close(): void;
  on(ev: 'open', fn: () => void): () => void;
  on(ev: 'close', fn: (reason: CloseReason) => void): () => void;
  on(ev: 'envelope', fn: (e: Envelope) => void): () => void;
}
```

契约：同一连接内保序；`send` 不抛异常只返回 boolean；`close` 后不得再触发 `open`；**不隐式重连**（重连策略属于 bridge，不属于管道）。
实现：`WsPeerTransport`（生产）/ `DirectPeerTransport`（直连）/ `MemoryPeerTransport`（测试）。

### B. `Rendezvous` + `Authenticator`（relay 侧）

```ts
export interface Rendezvous {
  readonly kind: string;
  listen(): Promise<{ url: string }>;
  close(): Promise<void>;
  peers(): Peer[];
  deliver(to: string, from: string, payload: unknown): boolean;
  on(ev: 'join', fn: (peer: Peer) => void): () => void;
  on(ev: 'leave', fn: (id: string) => void): () => void;
}

export interface Authenticator {
  readonly kind: string;
  verify(input: { id: string; role: Role; token: string; remote: string }):
    | { ok: true; principal: Principal }
    | { ok: false; code: RelayErrorCode; message: string };
}
```

**relay 不解析 payload** —— 这是核心不变量：以后加任何手机功能，公网那台机器都不用重新部署。

### C. `AgentBackend`（执行侧）

```ts
export interface Frame { seq: number; event: AgentEvent }

export interface AgentBackend {
  readonly kind: string;
  listSessions(): Promise<SessionSummary[]>;
  createSession(title?: string): Promise<SessionSummary>;
  renameSession(id: string, title: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  ensure(id: string): Promise<{ seq: number; running: boolean }>;
  history(id: string): Promise<ChatMessage[]>;
  submit(id: string, text: string, opts: { cid: string }):
    Promise<{ status: 'started' | 'queued' | 'duplicate'; startSeq: number }>;
  stop(id: string): void;
  answer(interactionId: string, answers: string[]): void;
  compact(id: string): Promise<boolean>;
  /** 先补 [since, head]，再接 live；实现内部必须保证无缝（F4） */
  subscribe(id: string, since: number, cb: (frame: Frame) => void): () => void;
}
```

实现：`HttpAgentBackend`（v1）/ `HostAgentBackend`（省一跳）/ `DurableAgentBackend`（走 `runTurn`，F1 的另一条路）。

---

## 5. 关键流程

### 5.1 提交

```
PWA: submit{cid, sid, text}
  → bridge: cid 已见过？ → 直接回原结果（幂等）
  → backend.submit → POST /api/sessions/:sid/queue（返回 status + startSeq）
  → res{rid, ok, d:{status, startSeq}}
  → 事件经 subscribe 持续推 evt{sid, seq, e}
```

### 5.2 审批

```
agent 调 bash（被 gate 包装）
  → gate: 命中白名单？ → 直接执行
  → 否则 emit interaction{id, questions:[允许一次/本会话允许/拒绝]}
  → bridge 转 evt 给手机
  → 手机 interact{id, answers}
  → bridge → POST /api/sessions/:sid/interact → submitInteractionAnswer(id)（进程内单例，F7）
  → gate 的 Promise resolve → 执行或返回拒绝串
```

**断线即拒绝**：bridge 收到 transport `close` 时，把该会话所有 pending 审批用 `['拒绝']` 结掉，避免 agent 干等满超时。

### 5.3 断线重连

```
PWA 在线时记录 lastSeq[sid]
重连 → attach{since:{sid:seq}}
  → bridge: 对每个 sid 重新 subscribe(sid, since)
  → 若桥进程重启导致 seq 断档 → reset{sid}，手机改走 history 全量
```

---

## 6. 失败矩阵（分布式视角）

| 场景 | 现象 | 处理 | 验证方式 |
|---|---|---|---|
| 手机切后台被挂起 | ws 断 | 重连 + `attach{since}` 补帧 | 真机切后台 60s 再回来 |
| 弱网重发 | 同一指令到达两次 | `cid` 去重 10 分钟，回放原结果 | 人为发两次同 `cid` |
| 事件乱序 | seq 跳号 | 客户端丢弃 `seq <= lastSeq` 的帧；缺口触发 `attach` | 注入乱序帧的单元测试 |
| 事件丢失 | 客户端缺帧 | `attach` 补拉；补不到 → `reset` | 掐断连接丢帧后重连 |
| 桥进程重启 | seq 归零 | `reset` → 全量 `/messages` | kill -9 后重连 |
| 中继重启 | 两端都掉线 | 各自重连，无状态不丢数据 | 重启 relay 观察重连 |
| 双进程写同一会话 | 历史被覆盖 | 提交前条数比对 → `stale_session` | 并发 submit 用例 |
| 审批期间断线 | agent 卡住 | 断开即置拒绝 | 断开后观察 agent 立刻继续 |
| 手机时间不同步 | — | 协议不依赖客户端时间，`seq` 单调即可 | 改手机时间后重连 |

幂等：`cid`（提交）、`rid`（请求-响应配对）。顺序：单连接保序 + `seq` 单调。补偿：`reset`（状态）与"断线拒绝"（审批）都可重入。

---

## 7. 事实 vs 假设

按 `architecture-decision` 要求，假设必须写清怎么验证或说明不验证的代价。

| # | 内容 | 类型 | 验证方式 / 不验证的代价 |
|---|---|---|---|
| A1 | 手机浏览器切后台 60s 会断 ws | 假设（经验） | 真机验证；不验证的代价：重连逻辑可能按错误前提设计 |
| A2 | 公网中继往返 p99 < 300ms | 假设 | 部署后 `ping` 实测；若超标，`text_delta` 会明显卡顿，需改批量合并 |
| A3 | 手机端 500 条事件内渲染不掉帧 | 假设 | 真机压测；超标的代价是长会话滑动卡 |
| A4 | `tsc --noEmit` 在目标项目 < 30s | 事实（本仓库 domain 实测数秒） | 换项目需复测；超时由 `totalTimeoutMs` 兜底 |
| A5 | Node 全局 `WebSocket` 可连 `wss` | 事实（本机已验证 `typeof WebSocket === 'function'`） | 部署时验证一次 TLS 握手 |

---

## 8. 不做的（YAGNI 判定）

每一项都回答了"它解决的是哪个**当前已发生**的问题"，答不出的就不做：

| 不做 | 理由 |
|---|---|
| PTY 隧道 | 当前需求是"远程下指令并看结果"，不是"远程操作终端"；Ink 重绘无法在手机上用 |
| 接管正在跑的 CLI 会话 | 需要改 CLI 加 IPC；当前使用方式是"手机发指令"，不是"接管现场" |
| 租约表 / 分布式锁 | 单人切设备，冲突窗口秒级；见 D3 |
| 离线指令堆积 | 中继不排队；bridge 才是真相源，手机 outbox 已够 |
| 多 PC 路由表 | `to` 一个字符串就够，等真有第二台机器再说 |
| 手写 TLS | 交给 Caddy 反代；自研 TLS 只增加故障面 |
| `steer` 真插话 | 需要在 loop 里加插入点；协议先占 `caps`，v1 退化为排队 |
| 手机端 diff 视图 | 不在当前验收标准内，先只读结果 |

---

## 9. 实施切片与验收

直连模式砍掉了 relay / bridge，剩下四块。

| 切片 | 内容 | 状态 | 验收 |
|---|---|---|---|
| S0 | `server`：token 鉴权、`--host` 绑定、局域网地址打印、静态页 | **已完成** | `test:remote` 10 项：401/错误 token/header 通过/静态页 503/日志不回显 token |
| S1 | `server`：`POST /attach`、`/queue` 的 `cid` 幂等与 `stale_session` | **已完成** | attach 后 `/stream` 不再 404（已测）；幂等与并发冲突**尚无自动化用例**（要真跑一轮才会触发，见剩余事项） |
| S2 | `domain`：审批 gate（工具层包装，`bash` / `job_kill`，白名单免审） | 未做 | 危险命令被拦；拒绝 / 超时 / 断线三条路径各一个用例 |
| S3 | `server/public/index.html`：单文件 PWA | 未做 | 真机：提交、流式、工具卡、审批卡、切后台 60s 回来状态不丢 |
| S4 | 真机联调 | 未做 | 手机填 IP 跑通一次真实任务 |

**剩余事项（明确记录，不当作已完成）**：

1. `cid` 幂等与 `stale_session` 目前只有实现，没有自动化覆盖 —— 需要一个不依赖 LLM 的注入点（例如给 `/queue` 加 `dryRun` 或可替换的 executor）才能进 CI。
2. 手机端页面尚未落地，`GET /` 现在返回 503 占位。
3. Windows 防火墙首次 listen 会弹窗，选错后表现为"能 ping 通但连不上"，需要有提示。


---

## 10. 凭据与部署要点

直连模式（当前 v1）：

- **不绑 loopback 就必须配 `REMOTE_TOKEN`**，否则服务器拒绝启动（fail closed）。
- 手机页面公开可访问（只是 HTML），所有 `/api/*` 需要 token；token 存手机 localStorage，只输一次。
- SSE 用 `?token=`，其余请求用 `x-remote-token` header。
- **明文 HTTP/WS**：局域网内可被同网段嗅探。仅限家庭网络使用，别在公共 WiFi 上开。
- Windows 防火墙首次会弹窗要求放行 Node，**选"取消"后表现为能 ping 通但连不上**。
- `WORKSPACE` 会把写边界锁在该目录；远程场景建议单独给一个工作区，别复用 `domain`。

将来加中继时的约束：

- 中继只做隧道（Cloudflare Tunnel / 反向代理），**不引入自定义应用协议**，手机端零改动。
- 隧道入口必须 TLS，并关掉带 query 的访问日志（token 在 query 里）。

