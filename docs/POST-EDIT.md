# 写后收尾：格式化 + 回读确认

> 状态：已实现，默认开启。
> 位置：`domain/src/tools/post-edit.ts`，由 `write_file` / `edit_file` 调用。

## 解决什么问题

在此之前，文件工具的返回值只有一句话：

```
Successfully wrote 1832 characters to src/a.ts
```

这句话只证明「`writeFile` 没抛异常」，不证明三件更要紧的事：

1. 写进去的内容**符合项目风格**（缩进、引号、换行）
2. 内容**真的落到了磁盘上**（不是被编码吃掉、不是被外部进程覆盖）
3. 落盘之后**没有被别的工具改坏**

参考两侧的做法补上：opencode 在 `write` / `edit` 成功后同步跑一次配置的 formatter；
DSH 用 `fs-observation-policy` 决定哪些改动需要回读确认。这里把两件事合到一个收尾阶段。

## 流程

```
write_file / edit_file
   ↓ 写入成功
detectFormatter()  →  有 prettier / biome / eslint 就地跑一次
   ↓                    （改了内容才说一句）
observeWrite()     →  重新读盘，确认改动真的在
   ↓
工具结果 = 原返回值 + （可选）[格式化] / [回读警告]
```

顺序不能反：**回读校验的必须是格式化之后的最终落盘状态**。

## 核心原则：正常情况零噪声

回读每次都做，但只有发现异常才输出；格式化只有真的改了内容才输出。
正常一次编辑的 token 增量是 **0**，出问题时才多出一两行。

这也是为什么没有把整份 diff 塞进工具结果：那是模型不需要的信息，只会在长会话里累积。

## 格式化器探测

从被改文件所在目录向上找项目根（`package.json` 所在），优先级：

| 顺序 | 依据 | 执行 |
|---|---|---|
| 1 | `biome.json` + `node_modules/.bin/biome` | `biome format --write <file>` |
| 2 | `.prettierrc*` / `prettier.config.*` + `.bin/prettier` | `prettier --write <file>` |
| 3 | eslint 配置 + `.bin/eslint` | `eslint --fix <file>` |

- 只对代码/文档扩展名生效（`ts/tsx/js/jsx/json/css/html/vue/svelte/md/yml…`），
  `.png`、`.zip` 这类直接跳过
- 超过 1 MiB 不格式化（prettier 对压缩后的单行文件可能跑很久）
- 探测结果按「项目根 + 配置文件 mtime + 二进制存在性」缓存
- 格式化失败**不会**让写操作失败，只在结果里附一行失败原因
- 格式化了但内容没变 → 一个字都不说

## 回读确认查什么

只查三件最容易出错、且一眼能看出的事：

1. **文件被写空了**（0 字节）
2. **写进去的内容读不回来** —— 被格式化器吞掉、编码转换丢失、外部进程覆盖
3. **该被替换掉的旧内容还在**（仅当新旧内容没有重叠时判断，避免把 `a` → `aa` 误报）

比较前会去掉所有空白：格式化会重排缩进和换行，但 token 不会变。
超过 2 MiB 的文件退化成只做 stat 检查，不读内容。

## 配置

```ts
new PlainAgent({
  postEdit: {
    enabled: true,          // 总开关
    format: true,           // 写后格式化
    observe: true,          // 写后回读
    timeoutMs: 20_000,      // 单次格式化超时
    maxFormatBytes: 1 << 20,   // 超过不格式化
    maxObserveBytes: 2 << 20,  // 超过只 stat 不回读
  },
});
```

`enabled: false` 时两个阶段都跳过，`write_file` / `edit_file` 的行为回到改动前。

## 与「写完就验」的分工

两者是不同粒度，别混：

| | 写后收尾（本文） | 交互式验证（`INTERACTIVE-VERIFICATION.md`） |
|---|---|---|
| 触发 | 每次 `write_file` / `edit_file` | 一轮任务结束 |
| 范围 | 单个文件 | 整个项目（typecheck / lint） |
| 成本 | 一次本地进程，零 token | 一次 `tsc`，几十秒级 |
| 目的 | 这次写对了没有 | 这轮改完项目还能不能编译 |

## 已知边界

- **`eslint --fix` 会改代码语义之外的写法**（比如自动加 `await`、改 `==` 为 `===`）。
  项目里同时有 prettier 和 eslint 时优先 prettier；只有 eslint 时才会用它。
- **并发写同一个文件**：回读能发现「内容对不上」，但不会帮你合并或重试。
- **GBK 文件**：回读走 `decodeFileText`，和 `read_file` 同一套解码，不会误报。
- **bash 写出的文件不经过这里**。重定向、`sed -i`、`git checkout` 都不在收尾范围内。

## 自测

```bash
pnpm --filter @plain-agent/domain test:post-edit
```

覆盖：三级探测优先级、非代码扩展名跳过、格式化真的改了文件、
回读的正常/内容不符/写空三种情况、`edit_file` 与 `write_file` 的端到端返回、
格式化器清空文件时结果里出现回读警告、关闭开关后完全不介入。
