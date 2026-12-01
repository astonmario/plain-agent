/**
 * Agent Core 类型定义
 * 完全独立于运行环境，不依赖 Electron、HTTP 等
 */

import type { TaskStore } from './tasks/store';
import type { VerificationCheck } from './tasks/verification';
import type { SessionPreferences } from './session-preferences';
import type { AnchorSnapshot } from './anchor';
import type { PathGuard, PathPolicy } from './tools/path-guard';

// ============ LLM 相关类型 ============

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string; // JSON string
  };
}

export interface LLMConfig {
  provider: string;
  apiKey: string;
  model: string;
  baseUrl?: string;
  maxTokens?: number;
}

// ============ Agent 事件类型 ============

export interface AgentEventMeta {
  timestamp: number;
  /** 一次 Runtime 提交对应一个 traceId，所有派生事件共享 */
  traceId?: string;
  /** 子步骤标识（预留：工具/LLM 调用） */
  spanId?: string;
  /** 关联的任务 ID */
  taskId?: string;
  /** 同一 trace 内递增序号 */
  seq?: number;
}

export type AgentEvent = AgentEventMeta &
  (
    | { type: 'user'; message: string }
    | { type: 'task-start'; taskId: string; task: string }
    | { type: 'task-end'; taskId: string }
    | { type: 'iteration'; index: number }
    | { type: 'thinking'; content: string }
    /** callId = LLM 返回的 tool_call.id；同一轮工具可能并发执行，界面应按 callId 配对 start/result */
    | { type: 'tool_start'; tool: string; args: any; callId?: string }
    | { type: 'tool_result'; tool: string; result: string; duration: number; callId?: string }
    | { type: 'text_delta'; delta: string }
    | { type: 'assistant'; message: string }
    | { type: 'error'; error: SerializedError }
    | { type: 'done'; result: string }
    | { type: 'stopped' }
    | { type: 'compression'; level: 1 | 2 | 3; tokensBefore: number; tokensAfter: number }
    | { type: 'session-warning'; reason: 'too-long' | 'frequent-compression'; suggestion: string }
    /**
     * 沙盒审计：一次工具动作被策略拒绝。
     * 只用于审计与可观测，不参与任务状态机——工具的拒绝结果仍以错误文案返回给模型。
     */
    | {
        type: 'sandbox-denied';
        /** 被拒绝的能力 */
        capability: 'read' | 'write' | 'exec' | 'network';
        /** 触发拒绝的工具名 */
        tool: string;
        /** 目标：文件路径 / 命令 / URL */
        target: string;
        /** 可读的拒绝原因 */
        reason: string;
      }
    /**
     * 交互式验证结果（写完就验）。
     * round=0 是本轮首次验证；autoFix 打开时，失败后会以 round=1 再跑一趟修复。
     */
    | {
        type: 'verification';
        passed: boolean;
        round: number;
        durationMs: number;
        changedFiles: string[];
        checks: {
          name: string;
          status: 'passed' | 'failed' | 'skipped';
          durationMs: number;
          error?: string;
        }[];
      }
    | { type: 'interaction'; id: string; questions: InteractionQuestion[] }
    | { type: 'subagent-created'; runId: string; task: string; depth: number }
    | { type: 'subagent-progress'; runId: string; message: string }
    | { type: 'subagent-completed'; runId: string; status: 'completed' | 'failed' | 'cancelled' | 'timeout'; output?: string }
  );

/** ask_question 工具的单个问题 */
export interface InteractionQuestion {
  question: string;
  header?: string;
  options?: string[];
  multiSelect?: boolean;
}

/** 技能条目（use_skill 返回 / create_skill 创建） */
export interface SkillEntry {
  name: string;
  description: string;
  content: string;
  /** SKILL.md 所在目录（内置技能可附带，供 agent 读 references/scripts） */
  dir?: string;
  /** 技能来源：project（项目级）> global（全局）> claude（Claude Code 兼容） */
  origin: 'global' | 'project' | 'claude';
}

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

// ============ 工具系统类型 ============

export interface Tool {
  name: string;
  description: string;
  schema: ToolSchema;
  handler: (args: any, ctx: ToolContext) => Promise<string>;
  meta?: ToolMeta;
}

export interface ToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, any>;
      required?: string[];
    };
  };
}

export interface ToolMeta {
  readonly?: boolean;      // 只读操作（可并发）
  concurrent?: boolean;     // 是否支持并发执行
  dangerous?: boolean;      // 危险操作（需要权限确认）
  /**
   * Recovery policy for an interrupted tool call.
   * - safe: read-only or otherwise safe to retry
   * - idempotent: retryable when the caller supplies the same call identity
   * - unsafe: the outcome may be unknown after a crash
   */
  replay?: 'safe' | 'idempotent' | 'unsafe';
  tags?: string[];          // 工具标签
}

export interface ToolContext {
  signal: AbortSignal;
  sessionId: string;
  /** Current persisted task ID, used to link child tasks. */
  taskId?: string;
  /** Stable identity of the currently executing model tool call. */
  toolCallId?: string;
  /** 让本次工具结果在下一轮 L1 压缩时豁免一次截断（用于回捞完整内容）。 */
  exemptToolResult?: (callId: string) => void;
  emitEvent: (event: AgentEvent) => void;
  storage?: SessionStorage;
  permissionCheck?: (tool: Tool, args: any, callId?: string) => Promise<boolean>;
  /** bash 后台任务注册表（JobRegistry）；undefined = 后台任务不可用 */
  jobs?: any;
  /**
   * P3-B：后台进程生命周期落库适配器（DurableProcessTracker）。
   * 只有存在持久任务时才有值；交互式会话保持纯内存行为。
   */
  processTracker?: import('./tools/jobs').JobProcessTracker;
  /**
   * 当前任务的持久化存储（有持久任务时才有值）。
   * ask_question 用它读取已落库的回答，避免重复提问。
   */
  taskStore?: import('./tasks/store').TaskStore;
  /** Windows 上 Git Bash 路径（可选，用于 bash 工具） */
  gitBashPath?: string;
  /** 可用技能注册表（agent 每次提交任务时构建；use_skill 用） */
  skills?: Map<string, SkillEntry>;
  /** 写后收尾：格式化 + 回读确认；undefined = 用默认配置（开启） */
  postEdit?: PostEditConfig;
  /** 工作区根：文件工具的默认基准与写边界 */
  workspaceRoot?: string;
  /** 路径守卫；存在时文件工具必须通过它校验读写边界 */
  pathGuard?: PathGuard;
  /** 执行边界策略；存在时网络类工具按 network 策略拒绝 */
  sandbox?: import('./executor/types').SandboxPolicy;
  /** 命令执行器；bash 等工具通过它跑子进程（缺省时回退本地裸跑） */
  executor?: import('./executor/types').Executor;
  /** 子 Agent 运行时（SubagentRuntime）；undefined = 子 Agent 不可用 */
  subagentRuntime?: any;
  /**
   * 本轮 trace 记录器（P3）。
   * 存在时 LLM / 工具执行会各自产出 span，并挂到本轮 trace 下；
   * 不存在则退化为只有事件上的 traceId，没有 span 时间线。
   */
  tracer?: import('./runtime/trace').Tracer;
}

// ============ 存储接口（依赖倒置）============

export interface SessionStorage {
  /**
   * taskId omitted = interactive session history.
   * taskId present = durable transcript for one long-running task.
   */
  saveMessage(sessionId: string, message: ChatMessage, taskId?: string): Promise<void>;
  loadMessages(sessionId: string, taskId?: string): Promise<ChatMessage[]>;
  saveEvent(sessionId: string, event: AgentEvent): Promise<void>;
  loadEvents(sessionId: string): Promise<AgentEvent[]>;
  createSession(sessionId: string, title: string, workspace?: string): Promise<void>;
  listSessions(): Promise<Session[]>;
  renameSession(sessionId: string, newTitle: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;

  /** 读取会话绑定的工作区路径；未绑定返回 null */
  getSessionWorkspace(sessionId: string): Promise<string | null>;
  /** 写入会话工作区；null 表示解绑（回退到默认文件夹） */
  setSessionWorkspace(sessionId: string, workspace: string | null): Promise<void>;

  /**
   * 以下三个方法为可选实现（后台任务结果持久化）。
   * 未实现的存储后端（如 CLI 的内存存储）退化为原有内存行为，
   * 仅影响"重启后结果不丢"这一特性，不影响正常运行。
   */
  /** 保存/更新任务记录（UPSERT）；实现方可顺带清理过期任务 */
  saveJob?(sessionId: string, job: PersistedJob): Promise<void>;
  /** 加载已完成但未回注（consumedAt 为空）的任务，用于重启恢复 */
  loadPendingJobs?(sessionId: string): Promise<PersistedJob[]>;
  /** 标记任务已回注；必须幂等（重复调用无副作用） */
  markJobConsumed?(sessionId: string, jobId: string): Promise<void>;

  /**
   * 会话级偏好（可选实现）。未实现时视为没有偏好，不影响对话。
   * 覆盖写入：调用方负责合并；空对象等同清除。
   */
  getSessionPreferences?(sessionId: string): Promise<SessionPreferences | null>;
  saveSessionPreferences?(sessionId: string, preferences: SessionPreferences): Promise<void>;

  /**
   * 工作记忆锚点（可选实现）。
   * 键 = sessionId + taskId（taskId 为空表示交互会话）。
   * 未实现时退化为“每次重新摘要”。
   */
  getAnchor?(sessionId: string, taskId?: string): Promise<AnchorSnapshot | null>;
  /** 版本必须单调递增；返回 false 表示被并发更新抢先。 */
  saveAnchor?(
    sessionId: string,
    anchor: AnchorSnapshot,
    taskId?: string,
    expectedVersion?: number,
  ): Promise<boolean>;
  deleteAnchor?(sessionId: string, taskId?: string): Promise<void>;
}

export interface Session {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  status: 'active' | 'archived';
  /** 会话绑定的工作区（绝对路径）；未绑定时回退到默认文件夹 */
  workspace?: string;
}

// ============ 后台任务持久化 ============

/**
 * 持久化的后台任务记录（回注防丢失）
 * 核心原则：任务结果先可靠落盘，是否被模型读取不影响保存。
 * consumedAt 为 null 表示已完成但尚未回注给模型（重启后需补注）。
 */
export interface PersistedJob {
  id: string;
  command: string;
  intent?: string;
  status: 'done' | 'error';
  exitCode: number | null;
  /** 截断后的输出（入库时约 50KB 上限） */
  output: string;
  truncated: boolean;
  startedAt: number;
  finishedAt?: number;
  /** 回注完成时间；null = 待回注 */
  consumedAt?: number | null;
}

// ============ 系统提示词上下文 ============

/** 追加到 system prompt 末尾的一段内容 */
export interface PromptSection {
  /** 稳定标识，便于去重与调试 */
  id: string;
  /** 有标题时渲染成 `## 标题`；没有就直接拼正文 */
  title?: string;
  content: string;
}

/**
 * 提示词上下文配置。
 *
 * 这是**纯加法**：基础人设（DEFAULT_SYSTEM_PROMPT 或调用方传入的 systemPrompt）
 * 保持不变，这里只决定在其后追加什么。基础人设不会被替换，也不该被替换。
 */
export interface PromptContextConfig {
  /**
   * 是否注入运行环境段（日期/OS/工作区/shell/git 分支/包管理器）。
   * 默认 true —— 这些是事实而不是人设，对通用 Agent 同样是净收益。
   * 设为 false 时拼出来的 prompt 与引入本机制之前逐字节相同。
   */
  environment?: boolean;
  /** 调用方追加的段，数组顺序即拼接顺序 */
  sections?: PromptSection[];
}

// ============ 写后收尾配置 ============

/**
 * write_file / edit_file 成功后的收尾：
 *   1. 格式化：项目里有 prettier / biome / eslint 就地对刚写的文件跑一次
 *   2. 回读确认：格式化之后再读一遍磁盘，确认改动真的落地
 *
 * 两者都遵循「正常情况零噪声」：只有格式化真的改了内容、或回读发现异常，
 * 才会在工具结果里多出一行。
 */
export interface PostEditConfig {
  /** 总开关，默认 true */
  enabled?: boolean;
  /** 写后格式化，默认 true */
  format?: boolean;
  /** 写后回读确认，默认 true */
  observe?: boolean;
  /** 单次格式化超时，默认 20_000 */
  timeoutMs?: number;
  /** 超过这个大小不格式化，默认 1 MiB */
  maxFormatBytes?: number;
  /** 超过这个大小只做 stat 检查、不读内容，默认 2 MiB */
  maxObserveBytes?: number;
}

// ============ 交互式验证配置 ============

/**
 * 「写完就验」：一轮任务里只要有文件被 write_file / edit_file 改过，
 * 就在收尾时跑一遍项目自带的检查，并把失败结果回灌给模型。
 *
 * 检查项默认自动探测（package.json 的 typecheck/lint → tsc → eslint）；
 * 显式传 checks 则完全覆盖探测结果。
 */
export interface InteractiveVerificationConfig {
  /** 总开关，默认 true */
  enabled?: boolean;
  /** 显式指定检查项；不传则自动探测 */
  checks?: VerificationCheck[];
  /** 单检查超时，默认 120_000 */
  timeoutMs?: number;
  /** 整轮验证预算，默认 300_000 */
  totalTimeoutMs?: number;
  /** 验证失败后是否自动补一轮修复，默认 true */
  autoFix?: boolean;
  /** 修复轮上限，默认 1（最多多跑一轮，避免烧 token 的死循环） */
  maxFixRounds?: number;
  /** 没有任何文件改动时是否仍然验证，默认 false */
  alwaysRun?: boolean;
  /** 探测时是否包含 package.json 的 test 脚本，默认 false */
  includeTests?: boolean;
}

// ============ Agent 配置 ============

export interface AgentConfig {
  llm: LLMConfig;
  tools: Tool[];
  maxIterations?: number;
  sessionId?: string;
  storage?: SessionStorage;
  permissionMode?: 'standard' | 'trust' | 'ask';
  historyManagement?: HistoryManagementConfig;
  /** 自定义 system prompt（默认使用内置提示词） */
  systemPrompt?: string;
  /** 启用子 Agent 功能（默认 false） */
  enableSubagents?: boolean;
  /** 子 Agent 配置 */
  subagentConfig?: {
    maxConcurrency?: number;
    defaultTimeout?: number;
    maxDepth?: number;
  };
  /** Persistent task store shared with SubagentRuntime. */
  taskStore?: TaskStore;
  /**
   * 复用已有的子 Agent 运行时（内部用：子 Agent 共享父级 runtime，
   * 使并发与递归深度全局统一计算）。优先于 enableSubagents。
   */
  subagentRuntime?: any;
  /** 固定 traceId（默认自动生成） */
  traceId?: string;
  /** 工作区根；函数形式支持会话切换后动态取值 */
  workspaceRoot?: string | (() => string);
  /** 路径策略；默认读 workspace + home，写仅 workspace */
  pathPolicy?: PathPolicy;
  /** 交互式验证（写完就验）；不传则使用默认配置（开启） */
  verification?: InteractiveVerificationConfig;
  /** 写后收尾（格式化 + 回读确认）；不传则使用默认配置（开启） */
  postEdit?: PostEditConfig;
  /**
   * 系统提示词上下文：在基础人设之后追加环境段 / 自定义段。
   * 不传 = 注入环境段；`{ environment: false }` = 与引入前的输出完全一致。
   */
  promptContext?: PromptContextConfig;
}

// ============ 消息历史管理配置 ============

export interface HistoryManagementConfig {
  enabled?: boolean;               // 是否启用历史管理（默认 true）
  maxTokens?: number;              // 最大 token 数（默认 200000）
  maxToolOutputLength?: number;    // 单个工具输出最大长度（默认 1000）
  keepRecentMessages?: number;     // 保留最近 N 条消息（默认 10）
  compressionThreshold?: number;   // 触发第二层压缩的 token 阈值（默认 150000）
  aggressiveThreshold?: number;    // 触发第三层激进压缩的阈值（默认 180000）
  autoCompress?: boolean;          // 是否自动压缩（默认 true）
}

// ============ Agent 执行结果 ============

export interface AgentLoopResult {
  result: string;
  messages: ChatMessage[];
  stopReason: 'completed' | 'stopped' | 'max_iterations' | 'paused' | 'error';
  iteration: number;
}

// ============ 权限相关 ============

export type PermissionMode = 'standard' | 'trust' | 'ask';

export interface PermissionContext {
  mode: PermissionMode;
  sessionCache: Set<string>; // 本会话已允许的工具调用
}
