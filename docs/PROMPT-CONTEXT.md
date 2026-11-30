# 系统提示词组合层

> 状态：已实现，默认开启（只多一段环境信息）。
> 位置：`domain/src/prompt-context.ts`

## 解决的问题

原来是这一行：

```ts
this.systemPrompt = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
```

**整体替换语义**。任何人想加一点东西（环境信息、项目约定、某个前端的约定），
都得复制整份提示词再改。复制三次之后仓库里就会出现「通用版 / 编程版」两套人设，
从此分叉。

组合层把这件事拆开：**基础人设只被追加，从不被替换**。

```
systemPrompt = 基础人设（DEFAULT_SYSTEM_PROMPT 或调用方传入的 systemPrompt）
             + ## 运行环境          ← 默认注入，可关
             + 调用方传入的 sections ← 顺序即数组顺序
```

## 不变量

1. 基础人设原样保留在开头。默认配置下，`systemPrompt.startsWith(DEFAULT_SYSTEM_PROMPT)` 恒成立。
2. `promptContext: { environment: false }` 时，输出与引入本机制之前**逐字节相同**。
3. `config.systemPrompt` 仍然是「替换」语义 —— 传了自定义人设就用它当基础，组合层不会改写它。
4. 段落顺序固定、内容在会话内稳定（见下），不破坏 provider 的前缀缓存。

测试里对 1～3 都有断言，包括对 `DEFAULT_SYSTEM_PROMPT` 开头那句
「你是一个通用 AI 助手」的回归检查 —— 防止后续改动把人设偷偷换成编码专用。

## 环境段长什么样

在本仓库实际输出（`WORKSPACE=domain`）：

```
## 运行环境
- 当前日期：2026-12-01 星期二（时区 Asia/Shanghai）
- 操作系统：Windows 10.0.26300（x64），Node v24.22.0
- 工作区：D:\code\plain-agent\domain
- 进程当前目录：D:\code\plain-agent
- Shell：C:\Program Files\Git\bin\bash.exe（bash 工具通过它执行命令）
- Git 分支：master（有未提交改动）
- 包管理器：pnpm
- 路径：Windows 路径分隔符为 \，多数工具同时接受 /
```

这些全是**事实**，不是人设。对「今天几号」「我这机器什么环境」「项目用什么包管理器」
这类问题，通用 Agent 和编码 Agent 一样需要。

## 为什么要强调「稳定」

环境段如果每轮都变（比如塞进秒级时间戳），provider 的前缀缓存会从 system prompt
起整段失效，长会话的输入成本会成倍上升。所以：

- 日期精确到**天**，不含时钟
- 每个 agent 实例在**构造时采集一次**，之后不再刷新
- 采集项都是会话级常量（OS、工作区、shell、分支）

代价是：一个跨过午夜的长会话，里面写的还是昨天。这是刻意的取舍 —— 稳定比精确值钱。

## 配置

```ts
new PlainAgent({
  promptContext: {
    environment: false,                       // 关掉环境段
    sections: [
      { id: 'ui', title: '界面约定', content: '...' },
    ],
  },
});
```

- `environment` 默认 `true`
- `sections` 默认空；空内容的段会被跳过，不会产生多余空行

典型用法（属于后续工作，本次未做）：

- CLI：把 ` ```options ` 块的说明从默认提示词挪成自己的 section
- 项目级：把 `AGENTS.md` 的内容作为一个 section 注入，**有文件才加**

## 已知边界

- git 分支 / 脏状态探测各跑一次 `git`，超时 800ms；失败时对应行降级为
  「不是 git 仓库或 git 不可用」，不影响对话
- 子 agent 会各自采集一次（值相同），多花几毫秒
- 环境段约 150 tokens，属于会话级常量，边际成本接近 0

## 自测

```bash
pnpm --filter @plain-agent/domain test:prompt-context
```

覆盖：无段时逐字节不变、空段跳过、标题渲染与顺序、`environment:false` 零追加、
默认注入且含工作区/日期/Node 版本、连续采集结果一致、不含秒级时间戳、
自定义 sections 排环境段之后，以及 agent 层的「基础人设是前缀」与「自定义人设不被改写」。
