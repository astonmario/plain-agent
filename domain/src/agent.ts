/**
 * Agent 主类（事件发射器）
 *
 * 核心职责：
 * 1. 任务管理：接收任务提交，执行 ReAct 循环，返回结果
 * 2. 生命周期控制：支持多任务并发，按任务 ID 精确停止
 * 3. 事件发射：将执行过程中的事件（思考、工具调用、结果等）发射出去
 * 4. 权限管理：根据配置的权限模式检查工具执行权限
 * 5. 会话存储：可选地将消息和事件持久化到存储后端
 *
 * 设计特点：
 * - 完全独立于运行环境（不依赖 Electron、HTTP 等）
 * - 基于 Node.js EventEmitter 实现事件驱动
 * - 支持依赖注入（storage、tools 由外部提供）
 * - 使用 AbortController 实现可取消的任务执行
 */

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { resolve } from 'path';
import { agentLoop } from './loop';
import type { AgentLoopBoundary, AgentLoopOptions } from './loop';
import { HistoryManager } from './history-manager';
import type { AnchorSnapshot } from './anchor';
import { createHistoryLookupTool, createHistorySearchTool } from './tools/history-lookup';
import { BackgroundJobService, type PendingJobResult } from './jobs/service';
import { DurableProcessTracker } from './tasks/process-tracker';
import { ApprovalRequiredError, isApprovalRequiredError } from './tasks/approvals';
import { ChildWaitRequiredError, isChildWaitRequiredError } from './tasks/child-wait';
import { DEFAULT_SYSTEM_PROMPT } from './prompt';
import { composeSystemPrompt } from './prompt-context';
import { renderPreferencesPrompt } from './session-preferences';
import { discoverSkills } from './skills';
import { applyProxyConfig } from './proxy';
import { SubagentRuntime, getSubagentTools } from './subagent';
import type {
  AgentConfig,
  AgentEvent,
  ChatMessage,
  SessionStorage,
  ToolContext,
  PermissionContext,
  AgentLoopResult,
} from './types';
import type { TaskCheckpoint, TaskStore } from './tasks';
import { isVerificationRequired } from './tasks/verification';
import type { TaskVerificationPolicy } from './tasks/verification';
import type { AgentRuntime } from './runtime/types';
import { stampEvent } from './runtime/event-meta';
import { Tracer } from './runtime/trace';
import { ReplaySession, describeToolCall } from './runtime/replay';
import type {
  ReplayOptions,
  ReplayResult,
  ReplayToolCallStep,
  ReplayToolMode,
} from './runtime/replay';
import type { SpanStatus } from './runtime/trace';
import { PathGuard } from './tools/path-guard';
import { createSandboxExecutor, sandboxPolicyFor, toPathPolicy } from './executor';
import type { Executor, SandboxPolicy } from './executor';
import { listTouchedFiles, resetTouchedFiles } from './tools/file';
import {
  discoverProjectChecks,
  formatVerificationReport,
  isDocsOnly,
  resolveVerificationConfig,
  runVerification,
  summarizeReport,
  verificationLogDir,
} from './verify';
import type { ResolvedVerificationConfig, VerifyReport } from './verify';

export interface AgentTurnResult {
  status: 'paused' | 'completed' | 'waiting_child' | 'waiting_user' | 'blocked' | 'failed';
  output?: string;
  checkpointId?: string;
  childIds?: string[];
  approvalId?: string;
  reason?: string;
  error?: { name: string; message: string; stack?: string };
}

interface TaskExecutionContext {
  taskId: string;
  messages: ChatMessage[];
  iteration: number;
  checkpointId?: string;
}

/** 两个调用序列是否完全一致（顺序敏感） */
function sameSequence(expected: readonly string[], actual: readonly string[]): boolean {
  if (expected.length !== actual.length) return false;
  return expected.every((item, index) => item === actual[index]);
}

export class PlainAgent extends EventEmitter implements AgentRuntime {
  /** 一次 Runtime 提交的追踪 ID，所有事件共享 */
  readonly traceId: string;
  private eventSeq = 0;
  /**
   * 任务级 traceId 覆盖：一次 HTTP 提交的 traceparent 只应影响这一次提交，
   * 而不是整个会话。turn 结束后移除，回落到 Runtime 级别 traceId。
   */
  private readonly taskTraceIds = new Map<string, string>();
  /** 工作区根：字符串或动态取值函数（会话切换后可变化） */
  private readonly workspaceRootOption?: string | (() => string);
  // 任务控制器映射：taskId -> AbortController
  // 用于多任务并发管理，每个任务有独立的取消控制
  private taskControllers = new Map<string, AbortController>();
  /** P1：执行器缓存（key = 工作区 + 网络策略 + env 策略） */
  private readonly executors = new Map<string, Promise<Executor>>();

  // 完整的消息历史（永不删除，用于追溯）
  // 第一条固定为 system prompt（压缩时会保留，见 history-manager）
  private fullMessages: ChatMessage[] = [];

  // Long-running tasks use isolated transcripts instead of the shared session array.
  private taskContexts = new Map<string, TaskExecutionContext>();

  // system prompt（可通过 config.systemPrompt 覆盖）
  private systemPrompt: string;

  // 用于发送给 LLM 的压缩版本（按需生成）
  private compressedMessages: ChatMessage[] | null = null;

  // 可选的存储后端（用于持久化消息和事件）
  private storage: SessionStorage | null;

  // 会话 ID（一个 Agent 实例对应一个会话）
  private sessionId: string;

  // Agent 配置（LLM、工具、最大迭代次数等）
  private config: AgentConfig;

  // 权限上下文（权限模式 + 会话级缓存）
  private permissionContext: PermissionContext;

  // 消息历史管理器
  private historyManager: HistoryManager;

  // 后台任务结果服务（注册表 + 落库 + 下次注入）
  private jobService: BackgroundJobService;

  // P3-B：后台进程生命周期落库（懒创建；没有 TaskStore 时为 undefined）
  private processTrackerInstance?: DurableProcessTracker;

  // 子 Agent 运行时（可选）
  private subagentRuntime?: SubagentRuntime;

  // 交互式验证（写完就验）
  private readonly verifyConfig: ResolvedVerificationConfig;

  // 当前处于第几轮自动修复：0 = 本轮是用户发起的那一轮
  private remediationRound = 0;

  /**
   * 构造函数
   *
   * @param config Agent 配置对象
   *
   * 初始化流程：
   * 1. 设置配置（LLM、工具列表、最大迭代次数等）
   * 2. 初始化存储后端（可选）
   * 3. 生成或使用提供的会话 ID
   * 4. 初始化权限上下文（模式 + 缓存）
   * 5. 初始化消息历史管理器
   * 6. 自动注册历史追溯工具（如果启用了历史管理）
   *
   * 注意：构造函数不会自动加载历史消息，需要手动调用 loadHistory()
   */
  constructor(config: AgentConfig) {
    super();

    // 应用全局代理配置（读取环境变量 http_proxy/https_proxy）
    // 这会让 web_fetch、web_search、MCP SSE、LLM 调用等所有网络请求都走代理
    applyProxyConfig();

    this.config = config;
    this.traceId = config.traceId || randomUUID();
    this.workspaceRootOption = config.workspaceRoot;
    // 基础工具快照：下面会追加绑定本会话的工具（历史追溯等），子 Agent 只能继承快照
    const baseTools = config.tools;
    this.storage = config.storage || null;
    this.sessionId = config.sessionId || randomUUID();
    // 基础人设原样保留，只在后面追加环境段等上下文（promptContext.environment=false 时完全不加）
    this.systemPrompt = composeSystemPrompt(
      config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
      config.promptContext,
      this.currentWorkspaceRoot(),
    );
    this.verifyConfig = resolveVerificationConfig(config.verification);
    this.fullMessages = [{ role: 'system', content: this.systemPrompt }];
    this.permissionContext = {
      mode: config.permissionMode || 'standard',
      sessionCache: new Set(), // 用于缓存已授权的工具调用
    };

    // 后台任务结果服务：注册表 + 落库 + 下次 submit 注入
    this.jobService = new BackgroundJobService({
      sessionId: this.sessionId,
      storage: this.storage,
      emitEvent: (event) => this.emitEvent(event),
    });

    // 初始化历史管理器
    this.historyManager = new HistoryManager({
      enabled: config.historyManagement?.enabled ?? true,
      maxTokens: config.historyManagement?.maxTokens,
      maxToolOutputLength: config.historyManagement?.maxToolOutputLength,
      keepRecentMessages: config.historyManagement?.keepRecentMessages,
      compressionThreshold: config.historyManagement?.compressionThreshold,
      aggressiveThreshold: config.historyManagement?.aggressiveThreshold,
    });

    // 如果启用了历史管理，自动注册历史追溯工具
    if (this.historyManager && config.historyManagement?.enabled !== false) {
      const lookupTool = createHistoryLookupTool((taskId) => this.getHistoryMessages(taskId));
      const searchTool = createHistorySearchTool((taskId) => this.getHistoryMessages(taskId));

      // 添加到工具列表
      this.config.tools = [...this.config.tools, lookupTool, searchTool];
    }

    // 子 Agent 功能：复用传入的 runtime（子 Agent 场景），或按 enableSubagents 新建
    if (config.subagentRuntime) {
      this.subagentRuntime = config.subagentRuntime;
    } else if (config.enableSubagents) {
      this.subagentRuntime = new SubagentRuntime({
        agentFactory: (agentConfig: AgentConfig) => new PlainAgent(agentConfig),
        parentConfig: { ...config, tools: baseTools },
        taskStore: config.taskStore,
        maxConcurrency: config.subagentConfig?.maxConcurrency,
        defaultTimeout: config.subagentConfig?.defaultTimeout,
        maxDepth: config.subagentConfig?.maxDepth,
      });
    }
    if (this.subagentRuntime) {
      this.config.tools = [...this.config.tools, ...getSubagentTools()];
    }
  }

  /**
   * 取走全部未消化的后台任务结果（兼容旧 API）。
   * 正常流程由 BackgroundJobService 在 submit 时直接 drain。
   */
  takePendingJobResults(): PendingJobResult[] {
    return this.jobService.takePending();
  }

  /**
   * 从存储加载历史消息
   *
   * @returns Promise<number> 加载的消息数量
   *
   * 使用场景：
   * - 恢复之前的会话
   * - 应用重启后继续对话
   *
   * 注意：
   * - 加载的是完整历史（未压缩）
   * - 会清空当前的 fullMessages 和 compressedMessages
   * - 如果没有配置 storage，直接返回 0
   */
  async loadHistory(): Promise<number> {
    if (!this.storage) {
      return 0;
    }

    try {
      const messages = await this.storage.loadMessages(this.sessionId);
      // 保证 system prompt 在首位（存储中的历史不含 system 消息）
      this.fullMessages = messages.length > 0 && messages[0].role === 'system'
        ? messages
        : [{ role: 'system', content: this.systemPrompt }, ...messages];
      this.compressedMessages = null; // 清空压缩缓存

      // 恢复未回注的后台任务结果（服务内部会去重并发出提示事件）
      await this.jobService.recoverPending();

      return messages.length;
    } catch (error) {
      console.error('Failed to load history:', error);
      return 0;
    }
  }

  /**
   * Run one bounded, durable turn for a persisted task.
   * The task transcript is independent from the interactive session transcript.
   */
  async runTurn(
    taskId: string,
    prompt: string,
    options: { maxIterations?: number; traceId?: string } = {},
  ): Promise<AgentTurnResult> {
    if (this.taskControllers.has(taskId)) {
      return { status: 'failed', reason: `Task ${taskId} is already running` };
    }
    return this.withTaskTrace(taskId, options.traceId, async () => {
      const context = await this.loadTaskContext(taskId);
      const task = await this.getTaskStore()?.getTask(taskId);
      const appendTaskPrompt = prompt.length > 0 &&
        !context.messages.some(message => message.role === 'user');
      const maxIterations = options.maxIterations ??
        Math.min(this.config.maxIterations ?? 150, 10);

      this.emitTaskStarted(taskId, task?.prompt ?? prompt);
      return this.executeTaskTurn(context, task ?? null, prompt, {
        appendTaskPrompt,
        startIteration: context.iteration,
        maxIterations,
        pauseOnBudget: true,
      });
    });
  }

  /**
   * 绑定本轮 turn 的 traceId 并在结束后恢复。
   * 优先级：上游传入（traceparent）> 同一任务上一次的 trace > Runtime 级 traceId。
   */
  private async withTaskTrace<T>(
    taskId: string,
    traceId: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const previous = this.taskTraceIds.get(taskId);
    const effective = traceId ?? previous ?? this.traceId;
    this.taskTraceIds.set(taskId, effective);
    try {
      return await run();
    } finally {
      if (previous === undefined) this.taskTraceIds.delete(taskId);
      else this.taskTraceIds.set(taskId, previous);
    }
  }

  /**
   * Resume a task from its latest stable checkpoint.
   */
  async resume(
    taskId: string,
    checkpointId?: string,
    options: { traceId?: string } = {},
  ): Promise<AgentTurnResult> {
    return this.withTaskTrace(taskId, options.traceId, () => this.resumeTurn(taskId, checkpointId));
  }

  private async resumeTurn(
    taskId: string,
    checkpointId?: string,
  ): Promise<AgentTurnResult> {
    if (this.taskControllers.has(taskId)) {
      return { status: 'failed', reason: `Task ${taskId} is already running` };
    }
    const store = this.getTaskStore();
    const context = await this.loadTaskContext(taskId);
    const task = await store?.getTask(taskId);
    const checkpoint = checkpointId
      ? await store?.getCheckpoint(checkpointId)
      : task?.checkpointId
        ? await store?.getCheckpoint(task.checkpointId)
        : await store?.getLatestCheckpoint(taskId);

    this.emitTaskStarted(taskId, task?.prompt ?? '');

    if (checkpoint) {
      context.checkpointId = checkpoint.id;
      context.iteration = checkpoint.iteration;
    }

    // An after-LLM checkpoint with no pending tool calls already contains the
    // final assistant response. Replaying the model here would duplicate work.
    if (
      checkpoint?.state.phase === 'after_llm' &&
      checkpoint.state.nextAction === 'complete'
    ) {
      const finalMessage = [...context.messages]
        .reverse()
        .find(message => message.role === 'assistant' && !message.tool_calls?.length);
      await store?.appendEvent(taskId, 'resume-completed', {
        checkpointId: checkpoint.id,
        iteration: checkpoint.iteration,
      });
      const output = finalMessage?.content ?? '';
      this.emitEvent({
        type: 'done',
        result: output,
        timestamp: Date.now(),
      });
      this.emitTaskEnded(taskId);
      return {
        status: 'completed',
        output,
        checkpointId: checkpoint.id,
      };
    }

    const replay = await this.prepareReplay(taskId, checkpoint);
    if (replay.status === 'blocked') {
      this.emitEvent({
        type: 'error',
        error: { name: 'TaskBlockedError', message: replay.reason },
        timestamp: Date.now(),
      });
      return replay;
    }

    return this.executeTaskTurn(context, task ?? null, '', {
      appendTaskPrompt: false,
      startIteration: context.iteration,
      resumeToolCalls: replay.toolCalls,
      maxIterations: Math.min(this.config.maxIterations ?? 150, 10),
      pauseOnBudget: true,
      isResume: true,
    });
  }

  /**
   * 提交任务给 Agent 执行
   *
   * @param task 任务描述（用户的自然语言请求）
   * @param taskId 可选的任务 ID，不提供则自动生成 UUID
   * @returns Promise<string> 任务执行结果
   *
   * 执行流程：
   * 1. 生成或使用提供的任务 ID
   * 2. 创建该任务专属的 AbortController（支持多任务并发）
   * 3. 构建工具上下文（包含 signal、事件发射器、存储、权限检查）
   * 4. 发射 task-start 事件
   * 5. 调用 agentLoop 执行 ReAct 循环（LLM 推理 + 工具调用）
   * 6. 保存消息历史到存储（如果配置了 storage）
   * 7. 发射 task-end 事件
   * 8. 返回最终结果
   * 9. finally 块：清理该任务的 AbortController
   *
   * 异常处理：
   * - 捕获任何错误，序列化后发射 error 事件，然后重新抛出
   * - 调用者可以通过监听 'event' 事件来获取错误信息
   *
   * 多任务支持：
   * - 同一个 Agent 实例可以并发执行多个任务
   * - 每个任务有独立的 AbortController，互不干扰
   * - 可以通过 taskId 精确停止特定任务
   */
  private async loadAnchor(taskId?: string): Promise<AnchorSnapshot | null> {
    if (!this.storage?.getAnchor) return null;
    try {
      return await this.storage.getAnchor(this.sessionId, taskId);
    } catch (error) {
      console.error('Failed to load anchor:', error);
      return null;
    }
  }

  private async persistAnchor(anchor: AnchorSnapshot, taskId?: string): Promise<void> {
    if (!this.storage?.saveAnchor) return;
    try {
      const saved = await this.storage.saveAnchor(
        this.sessionId,
        anchor,
        taskId,
        anchor.version - 1,
      );
      if (!saved) {
        console.warn('Anchor version conflict; keeping in-memory anchor for this turn');
      }
    } catch (error) {
      console.error('Failed to save anchor:', error);
    }
  }

  private async deleteAnchor(taskId?: string): Promise<void> {
    if (!this.storage?.deleteAnchor) return;
    try {
      await this.storage.deleteAnchor(this.sessionId, taskId);
    } catch (error) {
      console.error('Failed to delete anchor:', error);
    }
  }

  async submit(task: string, taskId?: string): Promise<string> {
    // 生成任务 ID
    const id = taskId || randomUUID();

    // 用户发起的新一轮：清掉上一轮记录的文件改动。
    // 自动修复轮（remediationRound > 0）要保留，否则验证范围会被清空。
    if (this.remediationRound === 0) resetTouchedFiles(this.sessionId);

    // 创建该任务的中断控制器
    const abortController = new AbortController();
    this.taskControllers.set(id, abortController);

    // 待处理的后台任务结果 → prompt 前缀（预算与落盘标记由服务负责）
    task = this.jobService.drainPromptPrefix(task);

    // 构建工具上下文
    // 技能每任务重新扫描：新建/修改的技能下一条任务即可用
    const skills = discoverSkills(process.cwd());
    const workspaceRoot = this.currentWorkspaceRoot();
    // P1：permissionMode -> SandboxPolicy，命令与文件工具共用同一份边界
    const sandbox = sandboxPolicyFor(this.config.permissionMode, workspaceRoot);
    const pathGuard = this.createPathGuard(sandbox);
    const executor = await this.resolveExecutor(sandbox);
    const tracer = this.createTracer(id, this.traceId);
    const turnSpan = tracer.startSpan('agent.turn', { mode: 'interactive' });
    let spanStatus: SpanStatus = 'ok';
    const ctx: ToolContext = {
      signal: abortController.signal, // 用于取消任务执行
      sessionId: this.sessionId,
      taskId: id,
      emitEvent: (event: AgentEvent) => this.emitForTask(id, event), // 事件发射器
      storage: this.storage || undefined,
      permissionCheck: async (tool, args, callId) => {
        return await this.checkPermission(tool, args, { taskId: id, callId }); // 权限检查回调
      },
      exemptToolResult: (callId) => this.historyManager.exemptToolResult(callId),
      jobs: this.jobService.registry, // bash 后台任务注册表
      processTracker: this.getProcessTracker(), // P3-B：后台进程生命周期落库
      taskStore: this.getTaskStore(), // P3-C：ask_question 读取已落库的回答
      skills, // 可用技能注册表（use_skill / create_skill 用）
      subagentRuntime: this.subagentRuntime, // 子 Agent 运行时（spawn_subagent 等工具用）
      workspaceRoot,
      pathGuard,
      sandbox, // P1：执行边界（cwd / env / 网络）
      executor, // P1：命令统一走执行器
      postEdit: this.config.postEdit,
      tracer, // P3：LLM / 工具 span 挂到本轮 trace
    };

    // 发射任务开始事件
    this.emitEvent({
      type: 'task-start',
      taskId: id,
      task,
      timestamp: Date.now()
    });

    try {
      // 准备发送给 LLM 的消息：优先复用已持久化的工作记忆锚点，只压缩新增部分
      const previousAnchor = await this.loadAnchor();
      const prepared = await this.historyManager.prepareContext(
        this.fullMessages,
        previousAnchor,
        this.config.llm,
        abortController.signal,
      );
      let messagesToSend = prepared.send;
      this.compressedMessages = messagesToSend;

      if (prepared.stale && previousAnchor) {
        await this.deleteAnchor();
      }
      if (prepared.changed && prepared.anchor) {
        await this.persistAnchor(prepared.anchor);
      }

      if (prepared.level > 0) {
        this.emitEvent({
          type: 'compression',
          level: prepared.level as 1 | 2 | 3,
          tokensBefore: prepared.tokensBefore,
          tokensAfter: prepared.tokensAfter,
          timestamp: Date.now(),
        });

        if (prepared.health.repetitionScore >= 0.4) {
          this.emitEvent({
            type: 'session-warning',
            reason: 'frequent-compression',
            suggestion: `检测到重复行为（${(prepared.health.repetitionScore * 100).toFixed(0)}%），Agent 可能陷入困境。建议检查任务或转人工处理。`,
            timestamp: Date.now()
          });
        }
      }

      // 会话偏好仍注入 system prompt（变化频率低）；技能目录不再注入，
      // 改为按需调用 list_skills，避免技能变化打掉整段前缀缓存。
      messagesToSend = await this.withSessionPreferences(messagesToSend);

      // 执行 ReAct 循环（核心逻辑在 loop.ts）
      // 注意：messagesToSend 会被 agentLoop 追加新消息，但开头是锚点 + tail，
      // 不能再用「与 fullMessages 的长度差」判断新增消息。
      const sendCount = messagesToSend.length;
      const result = await agentLoop(
        task,
        messagesToSend,
        ctx,
        this.config.tools,
        this.config.llm,
        this.config.maxIterations || 150
      );

      // 循环只会 push，所以从 sendCount 开始的就是本轮新增消息
      const newMessages: ChatMessage[] = messagesToSend.slice(sendCount);
      if (newMessages.length > 0) {
        this.fullMessages.push(...newMessages);
      }

      // 使压缩缓存失效（因为有新消息了）
      this.compressedMessages = null;

      // 保存消息到存储（保存完整版本，不是压缩版本）
      if (this.storage && newMessages.length > 0) {
        for (const msg of newMessages) {
          // Keep the legacy session transcript for CLI/Desktop display,
          // and also write the isolated task transcript for recovery.
          await this.storage.saveMessage(this.sessionId, msg);
          await this.storage.saveMessage(this.sessionId, msg, id);
        }
      }

      // 写完就验：本轮 write_file / edit_file 改过文件，就跑一遍项目自带检查。
      // 失败且允许自动修复时，用同一个 taskId 再跑一轮，把报告当任务描述喂回去。
      const verification = await this.runInteractiveVerification(id, abortController.signal);
      if (
        verification &&
        !verification.passed &&
        this.verifyConfig.autoFix &&
        this.remediationRound < this.verifyConfig.maxFixRounds &&
        !abortController.signal.aborted
      ) {
        this.remediationRound += 1;
        try {
          return await this.submit(formatVerificationReport(verification), id);
        } finally {
          this.remediationRound -= 1;
        }
      }

      // 发射任务完成事件
      this.emitEvent({
        type: 'task-end',
        taskId: id,
        timestamp: Date.now()
      });

      return result.result;
    } catch (error) {
      // 处理错误
      spanStatus = 'error';
      const serializedError = this.serializeError(error);
      this.emitEvent({
        type: 'error',
        error: serializedError,
        timestamp: Date.now()
      });
      throw error;
    } finally {
      turnSpan.end({ status: spanStatus });
      // 清理该任务的控制器（无论成功、失败还是取消）
      this.taskControllers.delete(id);
    }
  }

  /**
   * 回放指定任务的 LLM 调用记录（P3）。
   *
   * 以记录里的第一次请求为起点重跑同一个 ReAct 循环：模型响应全部来自记录，
   * 工具按 mode 决定真跑还是用记录结果。回放不写库、不改任务状态、不产 span，
   * 因此可以反复执行并对比两次轨迹。
   */
  async replay(taskId: string, options: ReplayOptions = {}): Promise<ReplayResult> {
    const store = this.getTaskStore();
    if (!store) throw new Error('回放需要 TaskStore：当前 Runtime 未启用持久化');

    const mode: ReplayToolMode = options.mode ?? 're-execute';
    const records = await store.listLLMCalls({ taskId, limit: 1000 });
    if (records.length === 0) {
      throw new Error(`任务 ${taskId} 没有 LLM 调用记录，无法回放`);
    }

    const task = await store.getTask(taskId);
    const prompt = task?.prompt ?? '';
    const session = new ReplaySession(records, mode);
    const abortController = new AbortController();
    const workspaceRoot = this.currentWorkspaceRoot();
    const sandbox = sandboxPolicyFor(this.config.permissionMode, workspaceRoot);
    const toolCalls: ReplayToolCallStep[] = [];
    const startedAt = Date.now();

    // 回放上下文：不挂 taskStore（不写库）、不挂 tracer（不污染任务 span）、
    // 不挂权限检查（记录里的工具调用在原始执行时已授权）。
    const ctx: ToolContext = {
      signal: abortController.signal,
      sessionId: this.sessionId,
      taskId,
      emitEvent: () => {
        // 回放不对外发事件：轨迹由 ReplayResult 返回
      },
      exemptToolResult: (callId) => this.historyManager.exemptToolResult(callId),
      jobs: this.jobService.registry,
      skills: discoverSkills(process.cwd()),
      subagentRuntime: this.subagentRuntime,
      workspaceRoot,
      pathGuard: this.createPathGuard(sandbox),
      sandbox,
      executor: await this.resolveExecutor(sandbox),
      postEdit: this.config.postEdit,
    };

    const loopResult: AgentLoopResult = await agentLoop(
      prompt,
      // 起点直接用记录里的第一次请求：system prompt、历史与用户输入都在里面
      records[0].messages.map((message) => ({ ...message })),
      ctx,
      this.config.tools,
      this.config.llm,
      options.maxIterations ?? this.config.maxIterations ?? 150,
      {
        appendTaskPrompt: false,
        recordLLMCalls: false,
        llmStream: session.llmStream,
        toolMock: mode === 'mock'
          ? (callId) => session.toolResultFor(callId)
          : undefined,
        onToolCallStart: (call, tool, args) => {
          toolCalls.push({ callId: call.id, tool, args, mocked: mode === 'mock' });
        },
      },
    );

    const expectedToolCalls = session.recordedToolCalls;
    const actualToolCalls = toolCalls.map((step) => describeToolCall(step.tool, step.args));
    const diffs = session.diffs.slice();
    if (!sameSequence(expectedToolCalls, actualToolCalls)) {
      diffs.push({
        kind: 'tool-sequence',
        index: -1,
        message: '回放的工具调用序列与记录不一致',
        expected: expectedToolCalls,
        actual: actualToolCalls,
      });
    }

    return {
      taskId,
      mode,
      matched: diffs.length === 0,
      steps: session.steps,
      toolCalls,
      expectedToolCalls,
      diffs,
      result: loopResult.result,
      stopReason: loopResult.stopReason,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * 交互式验证：本轮改过文件就跑一遍项目自带的检查。
   *
   * - 检查项由 discoverProjectChecks 探测（或用 config.verification.checks 显式指定）
   * - 事件里只带摘要，完整输出落在 ~/.plain-agent/verify/<session>/<task>/ 下
   * - 任何异常都吞掉：验证本身坏掉，不应该让一次正常对话失败
   */
  private async runInteractiveVerification(
    taskId: string,
    signal: AbortSignal,
  ): Promise<VerifyReport | null> {
    const cfg = this.verifyConfig;
    if (!cfg.enabled) return null;

    const touched = listTouchedFiles(this.sessionId);
    if (touched.length === 0 && !cfg.alwaysRun) return null;
    if (touched.length > 0 && isDocsOnly(touched) && !cfg.alwaysRun) return null;

    try {
      const workspaceRoot = this.currentWorkspaceRoot();
      const discovered = cfg.checks
        ? { root: workspaceRoot, checks: cfg.checks }
        : discoverProjectChecks(workspaceRoot, { includeTests: cfg.includeTests });
      if (discovered.checks.length === 0) return null;

      const report = await runVerification({
        root: discovered.root,
        checks: discovered.checks,
        signal,
        changedFiles: touched,
        timeoutMs: cfg.timeoutMs,
        totalTimeoutMs: cfg.totalTimeoutMs,
        logRoot: verificationLogDir(this.sessionId, taskId),
      });

      this.emitEvent({
        type: 'verification',
        passed: report.passed,
        round: this.remediationRound,
        durationMs: report.durationMs,
        changedFiles: report.changedFiles,
        checks: summarizeReport(report),
        timestamp: Date.now(),
      });

      return report;
    } catch (error) {
      console.error('Interactive verification failed:', error);
      return null;
    }
  }

  /**
   * durable 路径（runTurn / TaskOrchestrator）的验证入口。
   *
   * 与 submit 路径的区别：
   * - 任务自带验证策略时直接跳过 —— 编排器会在 runTurn 之后跑 runVerificationFlow，
   *   两者都跑就是同一轮验两遍
   * - 不做自动修复轮：runTurn 带 checkpoint / 预算语义，递归重入会破坏它
   */
  private async runTurnVerification(
    taskId: string,
    policy: TaskVerificationPolicy | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (isVerificationRequired(policy)) return;
    await this.runInteractiveVerification(taskId, signal);
  }

  /**
   * 停止任务执行
   *
   * @param taskId 可选的任务 ID，不提供则停止所有任务
   *
   * 工作原理：
   * - 调用 AbortController.abort()，将对应的 signal.aborted 设为 true
   * - loop.ts 中会在多个检查点检测 signal.aborted
   * - 工具开发者需要在长时间操作中主动检查 ctx.signal.aborted
   *
   * 行为：
   * - 提供 taskId：仅停止该任务，其他任务继续运行
   * - 不提供 taskId：停止所有正在运行的任务
   *
   * 注意：
   * - 这是"请求取消"而非"强制杀死"
   * - 实际停止时机取决于代码中检查点的位置
   * - 同步密集计算或未检查 signal 的工具可能无法立即停止
   *
   * @see docs/cancellation-guide.md 取消机制详细说明
   */
  stop(taskId?: string): void {
    if (taskId) {
      // 停止特定任务
      const controller = this.taskControllers.get(taskId);
      if (controller) {
        controller.abort();
        this.taskControllers.delete(taskId);
      }
    } else {
      // 停止所有任务
      this.taskControllers.forEach(controller => controller.abort());
      this.taskControllers.clear();
    }
  }

  /** AgentRuntime 接口：取消任务（等价于 stop） */
  cancel(taskId?: string): void {
    this.stop(taskId);
  }

  /**
   * 设置应用退出时是否终止后台任务（默认 true）
   *
   * @param enable false = detached 模式，退出时后台任务继续运行
   *
   * 使用场景：
   * - CLI 退出后让测试/构建继续跑
   * - 长时间任务不受应用重启影响
   *
   * 注意：
   * - detached 任务的日志仍会写入文件，重启后可用 job_output 查看
   * - 任务状态已持久化到 SQLite，重启后可看到"已完成"
   */
  setKillJobsOnExit(enable: boolean): void {
    this.jobService.setKillOnExit(enable);
  }

  /**
   * 销毁 Agent（清理资源）
   *
   * 执行步骤：
   * 1. 调用 stop() 停止所有正在运行的任务
   * 2. 移除所有事件监听器（防止内存泄漏）
   *
   * 使用场景：
   * - 应用退出前清理资源
   * - 不再需要该 Agent 实例时
   *
   * 注意：
   * - 销毁后该实例不应再被使用
   * - 存储后端不会被关闭（由外部管理）
   */
  destroy(): void {
    this.stop(); // 停止所有任务
    this.jobService.destroy(); // 退订 + 终止所有后台任务
    this.removeAllListeners();
  }

  /**
   * 获取当前运行的任务 ID 列表
   *
   * @returns string[] 正在运行的任务 ID 数组
   *
   * 用途：
   * - 监控 Agent 状态
   * - UI 显示当前任务列表
   * - 调试和日志记录
   */
  getRunningTasks(): string[] {
    return Array.from(this.taskControllers.keys());
  }

  /** Resume persisted direct children before replaying their parent task. */
  async recoverPendingSubagents(parentTaskId: string): Promise<string[]> {
    return this.subagentRuntime?.recoverPending(parentTaskId) ?? [];
  }

  /**
   * 获取当前会话 ID
   *
   * @returns string 会话 ID（UUID 格式）
   *
   * 用途：
   * - 跨组件传递会话标识
   * - 查询存储中的会话数据
   * - 日志记录和跟踪
   */
  getSessionId(): string {
    return this.sessionId;
  }

  /**
   * 获取会话消息历史
   *
   * @param full 是否返回完整版本（默认 false，返回压缩版本）
   * @returns ChatMessage[] 消息数组的副本（防止外部修改）
   *
   * 消息类型：
   * - user: 用户输入
   * - assistant: LLM 响应
   * - tool: 工具执行结果
   * - system: 系统提示（如果有）
   *
   * 注意：
   * - 返回的是副本，修改不会影响内部状态
   * - full=false: 返回发送给 LLM 的版本（可能被压缩）
   * - full=true: 返回完整历史（用于追溯、调试）
   */
  getMessages(full = false): ChatMessage[] {
    if (full) {
      return [...this.fullMessages];
    }
    // 如果有压缩缓存，返回压缩版本；否则返回完整版本
    return [...(this.compressedMessages || this.fullMessages)];
  }

  private getHistoryMessages(taskId?: string): ChatMessage[] {
    if (taskId) {
      return this.taskContexts.get(taskId)?.messages ?? this.fullMessages;
    }
    return this.fullMessages;
  }

  private getTaskStore(): TaskStore | undefined {
    return this.config.taskStore;
  }

  /**
   * P3-B：后台进程生命周期落库适配器。
   * 没有 TaskStore（纯内存 CLI 会话）时返回 undefined，后台任务保持原有行为。
   */
  private getProcessTracker(): DurableProcessTracker | undefined {
    const store = this.getTaskStore();
    if (!store) return undefined;
    this.processTrackerInstance ??= new DurableProcessTracker({ store });
    return this.processTrackerInstance;
  }

  /**
   * 把会话偏好追加到 system prompt。
   * 只改本次请求的副本，不写回 fullMessages / task transcript，
   * 避免偏好文本在历史里累积或影响 prompt 缓存之外的持久内容。
   */
  private async withSessionPreferences(messages: ChatMessage[]): Promise<ChatMessage[]> {
    const storage = this.storage;
    if (!storage?.getSessionPreferences) return messages;
    const block = renderPreferencesPrompt(await storage.getSessionPreferences(this.sessionId));
    if (!block) return messages;

    const systemIndex = messages.findIndex(message => message.role === 'system');
    if (systemIndex === -1) {
      return [{ role: 'system', content: block }, ...messages];
    }
    return messages.map((message, index) =>
      index === systemIndex
        ? { ...message, content: `${message.content ?? ''}\n\n${block}` }
        : message,
    );
  }
  private async loadTaskContext(taskId: string): Promise<TaskExecutionContext> {
    const existing = this.taskContexts.get(taskId);
    if (existing) return existing;

    const stored = this.storage
      ? await this.storage.loadMessages(this.sessionId, taskId)
      : [];
    const messages = stored.length > 0 && stored[0].role === 'system'
      ? stored
      : [{ role: 'system' as const, content: this.systemPrompt }, ...stored];
    const task = await this.getTaskStore()?.getTask(taskId);
    const context: TaskExecutionContext = {
      taskId,
      messages,
      iteration: 0,
      checkpointId: task?.checkpointId,
    };
    const checkpoint = task?.checkpointId
      ? await this.getTaskStore()?.getCheckpoint(task.checkpointId)
      : undefined;
    if (checkpoint) context.iteration = checkpoint.iteration;
    this.taskContexts.set(taskId, context);
    return context;
  }

  private async executeTaskTurn(
    context: TaskExecutionContext,
    task: Awaited<ReturnType<TaskStore['getTask']>>,
    prompt: string,
    options: AgentLoopOptions & { maxIterations: number },
  ): Promise<AgentTurnResult> {
    const abortController = new AbortController();
    this.taskControllers.set(context.taskId, abortController);
    // 本轮的改动从零开始记：验证只关心这一轮写了什么
    resetTouchedFiles(this.sessionId);
    const skills = discoverSkills(process.cwd());
    const workspaceRoot = this.currentWorkspaceRoot();
    const sandbox = sandboxPolicyFor(this.config.permissionMode, workspaceRoot);
    const pathGuard = this.createPathGuard(sandbox);
    const executor = await this.resolveExecutor(sandbox);
    const tracer = this.createTracer(
      context.taskId,
      this.taskTraceIds.get(context.taskId) ?? this.traceId,
    );
    const turnSpan = tracer.startSpan('agent.turn', {
      mode: 'task',
      resume: options.isResume === true,
      iteration: context.iteration,
    });
    let spanStatus: SpanStatus = 'ok';
    const ctx: ToolContext = {
      signal: abortController.signal,
      sessionId: this.sessionId,
      taskId: context.taskId,
      emitEvent: (event: AgentEvent) => this.emitForTask(context.taskId, event),
      storage: this.storage || undefined,
      permissionCheck: async (tool, args, callId) =>
        this.checkPermission(tool, args, { taskId: context.taskId, callId }),
      exemptToolResult: (callId) => this.historyManager.exemptToolResult(callId),
      jobs: this.jobService.registry,
      processTracker: this.getProcessTracker(),
      taskStore: this.getTaskStore(),
      skills,
      subagentRuntime: this.subagentRuntime,
      workspaceRoot,
      pathGuard,
      sandbox,
      executor,
      postEdit: this.config.postEdit,
      tracer,
    };
    const taskStore = this.getTaskStore();
    try {
      await taskStore?.appendEvent(context.taskId, options.isResume
        ? 'resume-started'
        : 'turn-started', {
        iteration: context.iteration,
        checkpointId: context.checkpointId,
      });
    } catch (error) {
      this.taskControllers.delete(context.taskId);
      throw error;
    }

    const persistMessage = async (message: ChatMessage): Promise<void> => {
      if (message.role !== 'system') {
        if (this.storage) {
          // Session history remains the user-visible aggregate history.
          await this.storage.saveMessage(this.sessionId, message);
          await this.storage.saveMessage(this.sessionId, message, context.taskId);
        }
      }
      // 先持久化消息再推进游标；恢复时游标只指向已写入的任务 transcript。
      context.messages.push(message);
      await taskStore?.appendEvent(context.taskId, 'message-persisted', {
        role: message.role,
        toolCallId: message.tool_call_id,
        cursor: context.messages.filter(item => item.role !== 'system').length,
      });
    };

    const persistCheckpoint = async (boundary: AgentLoopBoundary): Promise<void> => {
      context.iteration = boundary.iteration;
      if (!taskStore) return;
      const latest = await taskStore.getTask(context.taskId);
      const checkpoint: TaskCheckpoint = {
        id: randomUUID(),
        taskId: context.taskId,
        attempt: latest?.attempt ?? task?.attempt ?? 0,
        iteration: boundary.iteration,
        transcriptCursor: context.messages.filter(item => item.role !== 'system').length,
        state: {
          phase: boundary.phase,
          nextAction: boundary.nextAction,
          pendingChildIds: [],
          pendingJobIds: [],
          pendingToolCalls: boundary.pendingToolCalls,
        },
        summary: boundary.phase === 'after_llm'
          ? 'LLM response persisted; tool batch pending'
          : 'Tool batch persisted; ready for next model turn',
        createdAt: Date.now(),
      };
      // checkpoint 与事件需由存储层原子提交，并校验当前 attempt/lease，避免过期 worker 覆盖新状态。
      const committed = await taskStore.commitCheckpoint(
        context.taskId,
        checkpoint,
        {
          type: 'checkpoint-created',
          data: {
            checkpointId: checkpoint.id,
            iteration: checkpoint.iteration,
            phase: checkpoint.state.phase,
          },
        },
        latest?.leaseOwner && latest.attempt !== undefined
          ? { workerId: latest.leaseOwner, attempt: latest.attempt, leaseId: latest.leaseId }
          : undefined,
      );
      if (!committed) {
        throw new Error(`Could not commit checkpoint for task ${context.taskId}`);
      }
      context.checkpointId = checkpoint.id;
    };

    try {
      const previousAnchor = await this.loadAnchor(context.taskId);
      const prepared = await this.historyManager.prepareContext(
        context.messages,
        previousAnchor,
        this.config.llm,
        abortController.signal,
      );
      let messagesToSend = prepared.send;

      if (prepared.stale && previousAnchor) {
        await this.deleteAnchor(context.taskId);
      }
      if (prepared.changed && prepared.anchor) {
        await this.persistAnchor(prepared.anchor, context.taskId);
      }
      if (prepared.level > 0) {
        this.emitEvent({
          type: 'compression',
          level: prepared.level as 1 | 2 | 3,
          tokensBefore: prepared.tokensBefore,
          tokensAfter: prepared.tokensAfter,
          timestamp: Date.now(),
        });
      }
      messagesToSend = await this.withSessionPreferences(messagesToSend);

      const result = await agentLoop(
        prompt,
        messagesToSend,
        ctx,
        this.config.tools,
        this.config.llm,
        options.maxIterations,
        {
          ...options,
          onMessage: persistMessage,
          onBoundary: persistCheckpoint,
          onToolCallStart: async (call, tool, args) => {
            await taskStore?.appendEvent(context.taskId, 'tool-call-started', {
              callId: call.id,
              tool,
              args,
            });
          },
          onToolCallComplete: async (call, tool, output) => {
            await taskStore?.appendEvent(context.taskId, 'tool-call-completed', {
              callId: call.id,
              tool,
              result: output,
            });
          },
        },
      );
      context.iteration = result.iteration;
      if (result.stopReason === 'completed') {
        // 写完就验（durable 路径）：CLI / 桌面走 runTurn，不经过 submit()。
        // 任务自带验证策略时交给编排器的 runVerificationFlow，避免同一轮验两遍。
        await this.runTurnVerification(context.taskId, task?.verification, abortController.signal);
        this.emitTaskEnded(context.taskId);
        return {
          status: 'completed',
          output: result.result,
          checkpointId: context.checkpointId,
        };
      }
      if (result.stopReason === 'paused') {
        await taskStore?.appendEvent(context.taskId, 'turn-paused', {
          checkpointId: context.checkpointId,
          iteration: result.iteration,
        });
        return {
          status: 'paused',
          checkpointId: context.checkpointId,
        };
      }
      if (result.stopReason === 'stopped') {
        return { status: 'failed', reason: 'stopped' };
      }
      return { status: 'failed', reason: result.result };
    } catch (error) {
      spanStatus = 'error';
      // P3-C：工具在等用户审批，这不是失败，也不是可自动重试的错误。
      // after_llm checkpoint 已经落库（含 pendingToolCalls），恢复时复用同一个 callId。
      if (isApprovalRequiredError(error)) {
        spanStatus = 'ok';
        await taskStore?.appendEvent(context.taskId, 'turn-waiting-user', {
          approvalId: error.approvalId,
          tool: error.tool,
          callId: error.callId ?? null,
          attempt: task?.attempt ?? 0,
          checkpointId: context.checkpointId,
        });
        return {
          status: 'waiting_user',
          approvalId: error.approvalId,
          reason: `approval-required: ${error.tool}`,
          checkpointId: context.checkpointId,
        };
      }
      if (isChildWaitRequiredError(error)) {
        spanStatus = 'ok';
        await taskStore?.appendEvent(context.taskId, 'turn-waiting-child', {
          childIds: error.childIds,
          attempt: task?.attempt ?? 0,
          checkpointId: context.checkpointId,
        });
        return {
          status: 'waiting_child',
          childIds: error.childIds,
          reason: `waiting-for-children: ${error.childIds.length}`,
          checkpointId: context.checkpointId,
        };
      }
      const serialized = this.serializeError(error);
      await taskStore?.appendEvent(context.taskId, 'turn-failed', serialized);
      return { status: 'failed', error: serialized };
    } finally {
      turnSpan.end({ status: spanStatus });
      this.taskControllers.delete(context.taskId);
    }
  }

  private emitTaskStarted(taskId: string, task: string): void {
    this.emitEvent({
      type: 'task-start',
      taskId,
      task,
      timestamp: Date.now(),
    });
  }

  private emitTaskEnded(taskId: string): void {
    this.emitEvent({
      type: 'task-end',
      taskId,
      timestamp: Date.now(),
    });
  }

  private async prepareReplay(
    taskId: string,
    checkpoint: TaskCheckpoint | null | undefined,
  ): Promise<{ status: 'ready'; toolCalls: import('./types').ToolCall[] } | { status: 'blocked'; reason: string }> {
    const pending = checkpoint?.state.pendingToolCalls ?? [];
    if (pending.length === 0) return { status: 'ready', toolCalls: [] };
    const store = this.getTaskStore();
    if (!store) return { status: 'ready', toolCalls: pending };
    // 从事件日志区分“已完成但 transcript 尚未补齐”和“执行结果未知”的工具调用。
    const events = await store.listEvents(taskId);
    const completed = new Map<string, string>();
    const started = new Map<string, { tool: string }>();
    for (const event of events) {
      const data = event.data as Record<string, unknown>;
      if (event.type === 'tool-call-started' && typeof data.callId === 'string') {
        started.set(data.callId, { tool: String(data.tool ?? '') });
      }
      if (event.type === 'tool-call-completed' && typeof data.callId === 'string') {
        completed.set(data.callId, String(data.result ?? ''));
      }
    }

    const context = this.taskContexts.get(taskId);
    if (!context) return { status: 'ready', toolCalls: pending };
    for (const call of pending) {
      if (!completed.has(call.id)) continue;
      if (context.messages.some(message => message.tool_call_id === call.id)) continue;
      const toolMessage: ChatMessage = {
        role: 'tool',
        tool_call_id: call.id,
        content: completed.get(call.id) ?? '',
      };
      if (this.storage) {
        await this.storage.saveMessage(this.sessionId, toolMessage);
        await this.storage.saveMessage(this.sessionId, toolMessage, taskId);
      }
      context.messages.push(toolMessage);
    }

    const replayable = [];
    for (const call of pending) {
      if (completed.has(call.id)) continue;
      const tool = this.config.tools.find(item => item.name === call.function.name);
      const replayPolicy = tool?.meta?.replay ?? (tool?.meta?.readonly ? 'safe' : 'unsafe');
      if (started.has(call.id) && replayPolicy === 'unsafe') {
        // 有副作用的工具若在崩溃前启动但未记下结果，重放可能重复执行，因此将任务阻塞交由人工处理。
        const reason = `Tool ${call.function.name} started before the crash and its result is unknown`;
        await store.appendEvent(taskId, 'task-blocked', {
          reason: 'unknown-tool-outcome',
          callId: call.id,
          tool: call.function.name,
        });
        return { status: 'blocked', reason };
      }
      replayable.push(call);
      await store.appendEvent(taskId, 'resume-replayed', {
        callId: call.id,
        tool: call.function.name,
        policy: replayPolicy,
      });
    }
    return { status: 'ready', toolCalls: replayable };
  }

  /**
   * 获取消息历史的 token 使用情况
   *
   * @param useCompressed 是否基于压缩版本计算（默认 true）
   * @returns 包含 tokens、百分比、是否需要压缩等信息
   */
  getHistoryUsage(useCompressed = true) {
    const usingCompressed = useCompressed &&
      Boolean(this.compressedMessages) &&
      this.compressedMessages !== this.fullMessages;
    const messages = usingCompressed ? this.compressedMessages! : this.fullMessages;
    const usage = this.historyManager.getTokenUsage(messages);
    return {
      ...usage,
      /** 未压缩的完整历史估算值，用于展示压缩前后对比 */
      rawTokens: this.historyManager.getTokenUsage(this.fullMessages).tokens,
      /** 当前展示的是否为压缩后的历史 */
      compressed: usingCompressed,
    };
  }

  /**
   * 手动触发消息历史压缩
   *
   * @param useQuickMode 是否使用快速模式（仅第一层，不调用 LLM）
   * @returns Promise<void>
   *
   * 使用场景：
   * - 用户主动要求清理历史
   * - 在长时间任务前预先压缩
   * - 测试压缩效果
   *
   * 注意：
   * - 压缩不会修改 fullMessages
   * - 仅更新 compressedMessages 缓存
   */
  async compressHistory(useQuickMode = false): Promise<void> {
    if (useQuickMode) {
      this.compressedMessages = this.historyManager.compressQuick(this.fullMessages);
      return;
    }

    const previous = await this.loadAnchor();
    const prepared = await this.historyManager.prepareContext(
      this.fullMessages,
      previous,
      this.config.llm,
    );
    this.compressedMessages = prepared.send;
    if (prepared.stale && previous) {
      await this.deleteAnchor();
    }
    if (prepared.changed && prepared.anchor) {
      await this.persistAnchor(prepared.anchor);
    }
  }

  /**
   * 获取特定消息的完整内容（追溯工具输出）
   *
   * @param index 消息在完整历史中的索引
   * @returns ChatMessage | undefined
   *
   * 使用场景：
   * - LLM 提到了某个工具调用的结果，但压缩版本中被截断
   * - 用户要求查看完整的日志、API 响应等
   * - 调试和审计
   */
  getFullMessage(index: number): ChatMessage | undefined {
    return this.fullMessages[index];
  }

  /**
   * 搜索完整历史中的工具输出
   *
   * @param toolName 工具名称
   * @param searchText 可选的搜索文本
   * @returns 匹配的消息及其索引
   */
  searchToolOutputs(toolName?: string, searchText?: string): Array<{ index: number; message: ChatMessage }> {
    const results: Array<{ index: number; message: ChatMessage }> = [];

    this.fullMessages.forEach((msg, index) => {
      if (msg.role !== 'tool') return;

      // 如果指定了工具名，需要从前一条 assistant 消息获取
      if (toolName) {
        const prevMsg = this.fullMessages[index - 1];
        if (!prevMsg?.tool_calls?.some(tc => tc.function.name === toolName)) {
          return;
        }
      }

      // 如果指定了搜索文本
      if (searchText && !msg.content?.includes(searchText)) {
        return;
      }

      results.push({ index, message: msg });
    });

    return results;
  }

  /**
   * 发射事件（类型安全）
   *
   * @param event AgentEvent 联合类型，包含所有可能的事件
   *
   * 事件类型：
   * - user: 用户消息
   * - task-start: 任务开始
   * - task-end: 任务完成
   * - iteration: ReAct 循环迭代
   * - thinking: LLM 思考中
   * - tool_start: 工具开始执行
   * - tool_result: 工具执行结果
   * - assistant: LLM 响应
   * - error: 错误发生
   * - done: 任务完成
   * - stopped: 任务被停止
   *
   * 执行流程：
   * 1. 如果配置了 storage，异步保存事件到存储
   * 2. 通过 EventEmitter 发射 'event' 事件
   *
   * 注意：
   * - 存储失败不会影响事件发射（仅打印错误）
   * - 外部通过 agent.on('event', handler) 监听
   */
  private emitEvent(event: AgentEvent): void {
    // 补齐 traceId / seq（taskId 由 emitForTask 负责）。
    // 任务级 trace 优先：HTTP 入口的 traceparent 只作用于那一次提交。
    const taskTrace = event.taskId ? this.taskTraceIds.get(event.taskId) : undefined;
    const meta = { traceId: taskTrace ?? this.traceId, seq: this.eventSeq };
    const stamped = stampEvent(event, meta, event.taskId);
    this.eventSeq = meta.seq;

    // 保存事件到存储（text_delta 不持久化：量太大且可由 assistant 消息还原）
    if (this.storage && stamped.type !== 'text_delta') {
      this.storage.saveEvent(this.sessionId, stamped).catch(err => {
        console.error('Failed to save event:', err);
      });
    }

    // 发射事件
    this.emit('event', stamped);
  }

  /** 每轮一个 tracer：traceId + 落库出口（有 TaskStore 时写 spans 表） */
  private createTracer(taskId: string, traceId: string): Tracer {
    const store = this.getTaskStore();
    return new Tracer({
      traceId,
      taskId,
      sessionId: this.sessionId,
      sink: store ? { saveSpan: (span) => store.saveSpan(span) } : undefined,
    });
  }

  /** 当前工作区根（支持函数形式动态取值） */
  private currentWorkspaceRoot(): string {
    const option = this.workspaceRootOption;
    if (typeof option === 'function') return resolve(option());
    return resolve(option ?? process.cwd());
  }

  /** 路径守卫：默认与 SandboxPolicy 共用同一份读写边界，config.pathPolicy 可覆盖 */
  private createPathGuard(sandbox: SandboxPolicy): PathGuard {
    return new PathGuard(this.config.pathPolicy ?? toPathPolicy(sandbox));
  }

  /**
   * 解析执行器（按工作区 + 策略缓存）
   *
   * 默认本地执行器；`PLAIN_AGENT_SANDBOX=container` 时尝试容器，
   * 运行时不可用会回退本地并告警，不会让任务直接失败。
   */
  private resolveExecutor(policy: SandboxPolicy): Promise<Executor> {
    const key = `${policy.workspaceRoot}|${policy.network}|${policy.env}`;
    const cached = this.executors.get(key);
    if (cached) return cached;

    const created = createSandboxExecutor(policy, {
      container: process.env.PLAIN_AGENT_SANDBOX === 'container',
      onFallback: (reason) => console.warn(`[sandbox] ${reason}`),
    });
    this.executors.set(key, created);
    return created;
  }

  /** 给指定任务发事件：统一补 taskId（task-start / task-end 自带） */
  private emitForTask(taskId: string, event: AgentEvent): void {
    if (event.taskId) {
      this.emitEvent(event);
      return;
    }
    this.emitEvent({ ...event, taskId } as AgentEvent);
  }

  /**
   * 权限检查
   *
   * @param tool 要执行的工具
   * @param args 工具参数
   * @returns Promise<boolean> true=允许执行，false=拒绝执行
   *
   * 权限模式：
   * 1. trust: 完全信任，所有工具无条件允许
   * 2. standard: 标准模式
   *    - 非危险工具：直接允许
   *    - 危险工具：进行简单检测（如 bash 命令中的危险关键词）
   * 3. ask: 询问模式
   *    - 危险工具需要用户确认：审批落库后抛出 ApprovalRequiredError，
   *      任务转入 waiting_user；用户决定后从 checkpoint 复用同一个 tool call 继续
   *
   * 会话缓存：
   * - 已授权的工具调用会被缓存（工具名 + 参数的组合）
   * - 相同的调用在会话内只需授权一次
   * - 缓存的 key 格式："{toolName}:{JSON.stringify(args)}"
   *
   * 危险工具判断：
   * - 通过 tool.meta.dangerous 标记
   * - bash 工具额外检查命令中的危险关键词
   */
  private async checkPermission(
    tool: any,
    args: any,
    options: { taskId?: string; callId?: string } = {},
  ): Promise<boolean> {
    const mode = this.permissionContext.mode;

    // ask_question 不用等危险工具判断：它在持久任务里走「落库提问 -> waiting_user」，
    // 交互式会话（没有 TaskStore）保持原来的进程内 interaction。
    if (tool.name === 'ask_question') {
      return this.handleQuestionApproval(tool, args, options);
    }

    // wait_subagent：子任务还没跑完时，父任务停到 waiting_child，不再占着租约阻塞。
    if (tool.name === 'wait_subagent') {
      return this.handleChildWait(args, options);
    }

    // trust 模式：全部允许
    if (mode === 'trust') {
      return true;
    }

    // 非危险操作：直接允许
    if (!tool.meta?.dangerous) {
      return true;
    }

    // 检查会话缓存
    const cacheKey = `${tool.name}:${JSON.stringify(args)}`;
    if (this.permissionContext.sessionCache.has(cacheKey)) {
      return true;
    }

    // ask 模式：持久化审批（有 TaskStore 时）或直接拒绝（交互式会话）
    if (mode === 'ask') {
      return this.requireApproval(tool, args, options, cacheKey);
    }

    // standard 模式：危险命令需要确认
    if (tool.name === 'bash') {
      // 简单的危险命令检测
      const cmd = args.command || '';
      const dangerous = ['rm -rf', 'format', 'del /f', ':(){:|:&};:'];
      const isDangerous = dangerous.some(d => cmd.includes(d));

      if (isDangerous) {
        return false;
      }
    }

    return true;
  }

  /**
   * P3-D：wait_subagent 之前检查子任务是否还在跑。
   *
   * 还有 queued/running 的子任务：抛出 ChildWaitRequiredError，
   * 由编排器把任务停到 waiting_child 并释放租约；子任务结束时
   * SubagentRuntime 登记 child_completed 唤醒。
   * 全部结束（或者没有持久任务）：返回 true，工具直接返回结果。
   */
  private async handleChildWait(
    args: any,
    options: { taskId?: string; callId?: string },
  ): Promise<boolean> {
    const store = this.getTaskStore();
    if (!store || !options.taskId) return true;
    const task = await store.getTask(options.taskId);
    if (!task || (task.status !== 'running' && task.status !== 'verifying')) return true;

    const runId = typeof args?.run_id === 'string' ? args.run_id : undefined;
    const children = await store.listChildren(task.id);
    const unfinished = children.filter(
      child =>
        (child.status === 'queued' || child.status === 'running') &&
        (runId === undefined || child.id === runId),
    );
    if (unfinished.length === 0) return true;
    throw new ChildWaitRequiredError(unfinished.map(child => child.id));
  }

  /**
   * P3-C：ask_question 的持久化问答。
   *
   * - 没有持久任务：返回 true，工具走原来的进程内 interaction（行为不变）；
   * - 已有 allowed 审批：返回 true，工具从库里读取答案直接返回（不再阻塞）；
   * - 已有 pending 审批：抛出同一 approvalId（不重复提问）；
   * - denied / expired：拒绝，工具不执行；
   * - 没有审批：落库后抛出 ApprovalRequiredError，任务转 waiting_user。
   */
  private async handleQuestionApproval(
    tool: any,
    args: any,
    options: { taskId?: string; callId?: string },
  ): Promise<boolean> {
    const store = this.getTaskStore();
    if (!store || !options.taskId || !options.callId) return true;
    const task = await store.getTask(options.taskId);
    if (!task) return true;
    if (task.status !== 'running' && task.status !== 'verifying') return true;

    const existing = await store.findApprovalForCall(task.id, task.attempt, options.callId);
    if (existing) {
      if (existing.status === 'pending') {
        throw new ApprovalRequiredError(existing.id, tool.name, options.callId);
      }
      return existing.status === 'allowed';
    }

    const approval = await store.createApproval({
      taskId: task.id,
      attempt: task.attempt,
      kind: 'question',
      tool: tool.name,
      questions: args?.questions ?? [],
      callId: options.callId,
    });
    this.emitEvent({
      type: 'thinking',
      content: `等待用户回答（approval ${approval.id.slice(0, 8)}），任务转入 waiting_user`,
      timestamp: Date.now(),
    });
    throw new ApprovalRequiredError(approval.id, tool.name, options.callId);
  }

  /**
   * P3-C：ask 模式下的持久化审批。
   *
   * - 没有持久任务 / 没有 callId：保持旧行为（直接拒绝），不动交互式路径；
   * - 已有 allowed 审批：允许并写回会话缓存；
   * - 已有 pending 审批：再次抛出同一个 approvalId（不重复建记录）；
   * - denied / expired / cancelled：拒绝；
   * - 没有审批：落库后抛出 ApprovalRequiredError，由编排器把任务转到 waiting_user。
   */
  private async requireApproval(
    tool: any,
    args: any,
    options: { taskId?: string; callId?: string },
    cacheKey: string,
  ): Promise<boolean> {
    const store = this.getTaskStore();
    if (!store || !options.taskId || !options.callId) {
      return false;
    }
    const task = await store.getTask(options.taskId);
    if (!task) return false;
    if (task.status !== 'running' && task.status !== 'verifying') {
      // 任务已经不在执行态：不要在这里造审批。
      return false;
    }

    const existing = await store.findApprovalForCall(
      task.id,
      task.attempt,
      options.callId,
    );
    if (existing) {
      if (existing.status === 'allowed') {
        this.permissionContext.sessionCache.add(cacheKey);
        return true;
      }
      if (existing.status === 'pending') {
        throw new ApprovalRequiredError(existing.id, tool.name, options.callId);
      }
      return false;
    }

    const approval = await store.createApproval({
      taskId: task.id,
      attempt: task.attempt,
      kind: 'permission',
      tool: tool.name,
      args,
      callId: options.callId,
    });
    this.emitEvent({
      type: 'thinking',
      content: `工具 ${tool.name} 需要授权（approval ${approval.id.slice(0, 8)}），任务转入 waiting_user`,
      timestamp: Date.now(),
    });
    throw new ApprovalRequiredError(approval.id, tool.name, options.callId);
  }

  /**
   * 序列化错误对象
   *
   * @param error 任意类型的错误（Error 对象或其他值）
   * @returns 序列化后的错误对象（包含 name, message, stack）
   *
   * 用途：
   * - 将错误转换为可 JSON 序列化的格式
   * - 用于事件发射和存储
   * - 保留堆栈信息用于调试
   *
   * 处理逻辑：
   * - Error 实例：提取 name, message, stack
   * - 其他类型：标记为 UnknownError，转字符串作为 message
   */
  private serializeError(error: unknown): { name: string; message: string; stack?: string } {
    if (error instanceof Error) {
      return {
        name: error.name,
        message: error.message,
        stack: error.stack,
      };
    }
    return {
      name: 'UnknownError',
      message: String(error),
    };
  }

  /**
   * 类型安全的事件监听（重载 EventEmitter 方法）
   *
   * 限制事件名称为 'event'，listener 参数类型为 AgentEvent
   * 这样可以在编译时检查事件监听器的类型正确性
   *
   * 使用示例：
   * ```typescript
   * agent.on('event', (event) => {
   *   if (event.type === 'tool_start') {
   *     console.log(`工具 ${event.tool} 开始执行`);
   *   }
   * });
   * ```
   */
  on(event: 'event', listener: (event: AgentEvent) => void): this {
    return super.on(event, listener);
  }

  /**
   * 类型安全的一次性事件监听
   *
   * 监听器只会被触发一次，然后自动移除
   */
  once(event: 'event', listener: (event: AgentEvent) => void): this {
    return super.once(event, listener);
  }

  /**
   * 类型安全的事件监听器移除
   *
   * 移除指定的监听器函数
   */
  off(event: 'event', listener: (event: AgentEvent) => void): this {
    return super.off(event, listener);
  }
}
