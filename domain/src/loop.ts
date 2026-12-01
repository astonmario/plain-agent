/**
 * ReAct 循环引擎

 */

import { randomUUID } from 'node:crypto';
import { streamLLM, ToolCallAccumulator } from './llm';
import type { StreamChunk } from './llm';
import { metrics } from './runtime/metrics';
import { computeLLMRequestHash, snapshotMessages } from './tasks/llm-calls';
import type { LLMCallRecord } from './tasks/llm-calls';
import type { Span } from './runtime/trace';
import type {
  ChatMessage,
  LLMConfig,
  ToolContext,
  Tool,
  AgentLoopResult,
  ToolCall,
  ToolSchema
} from './types';

const CANCELLED_RESULT = '[已取消]';

/**
 * 工具能否与同轮其他工具并发执行：显式 meta.concurrent 优先，否则只读即可并发
 */
function isConcurrent(tool: Tool | undefined): boolean {
  if (!tool) return true; // 工具未找到只返回错误串，无副作用
  return tool.meta?.concurrent ?? tool.meta?.readonly ?? false;
}

/**
 * 把同一轮的 tool_calls 切成批次：连续的可并发调用合为一批并行执行，
 * 不可并发的调用单独成批。批次之间串行，保证有副作用的工具按 LLM 给出的顺序执行。
 */
function planBatches(calls: ToolCall[], tools: Tool[]): ToolCall[][] {
  const batches: ToolCall[][] = [];
  let current: ToolCall[] = [];
  for (const call of calls) {
    if (isConcurrent(tools.find(t => t.name === call.function.name))) {
      current.push(call);
    } else {
      if (current.length > 0) batches.push(current);
      batches.push([call]);
      current = [];
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * 模型流式调用签名。
 * 回放实现与真实实现同签名，loop 因此只认这个接口，不关心响应来自网络还是记录。
 */
export type LLMStreamFn = (
  config: LLMConfig,
  messages: ChatMessage[],
  tools: ToolSchema[],
  signal?: AbortSignal,
) => AsyncGenerator<StreamChunk>;

export interface AgentLoopBoundary {
  phase: 'after_llm' | 'after_tools';
  iteration: number;
  nextAction: 'continue' | 'complete';
  pendingToolCalls: ToolCall[];
}

export interface AgentLoopOptions {
  /** Append the user prompt before the first model call. */
  appendTaskPrompt?: boolean;
  /** Absolute iteration number to continue from. */
  startIteration?: number;
  /** Tool calls from an after_llm checkpoint that still need execution. */
  resumeToolCalls?: ToolCall[];
  /** Legacy submit() keeps its historical max-iteration result when false. */
  pauseOnBudget?: boolean;
  /** Distinguish a resumed turn from the first turn for task events. */
  isResume?: boolean;
  /** 模型调用实现；缺省走真实 streamLLM，回放时替换为记录流 */
  llmStream?: LLMStreamFn;
  /** 是否把每次 LLM 调用写入 TaskStore（回放素材）；缺省 true */
  recordLLMCalls?: boolean;
  /** mock 工具结果：返回字符串时跳过真实执行（回放 mock 模式） */
  toolMock?: (callId: string, toolName: string) => string | undefined;
  onMessage?: (message: ChatMessage) => void | Promise<void>;
  onBoundary?: (boundary: AgentLoopBoundary) => void | Promise<void>;
  onToolCallStart?: (call: ToolCall, toolName: string, args: unknown) => void | Promise<void>;
  onToolCallComplete?: (
    call: ToolCall,
    toolName: string,
    result: string,
  ) => void | Promise<void>;
}

/**
 * Agent 主循环：ReAct 范式
 * LLM → tool call → tool result → LLM ... 直到完成
 */
export async function agentLoop(
  task: string,
  messages: ChatMessage[],
  ctx: ToolContext,
  tools: Tool[],
  llmConfig: LLMConfig,
  maxIterations: number = 150,
  options: AgentLoopOptions = {},
): Promise<AgentLoopResult> {

  const appendTaskPrompt = options.appendTaskPrompt ?? true;
  if (appendTaskPrompt) {
    // 添加用户消息
    const userMsg: ChatMessage = {
      role: 'user',
      content: task,
    };
    messages.push(userMsg);
    await options.onMessage?.(userMsg);

    // 发射用户事件
    ctx.emitEvent({
      type: 'user',
      message: task,
      timestamp: Date.now(),
    });
  }

  // 构建工具 schema
  const toolSchemas = tools.map(t => t.schema);

  // ReAct 主循环
  for (let i = 0; i < maxIterations; i++) {
    const iteration = (options.startIteration ?? 0) + i + 1;
    // 检查中断信号
    if (ctx.signal.aborted) {
      ctx.emitEvent({
        type: 'stopped',
        timestamp: Date.now(),
      });
      return {
        result: '[stopped]',
        messages,
        stopReason: 'stopped',
        iteration,
      };
    }

    // 发射迭代事件
    ctx.emitEvent({
      type: 'iteration',
      index: i + 1,
      timestamp: Date.now(),
    });

    // 调用 LLM
    ctx.emitEvent({
      type: 'thinking',
      content: '思考中...',
      timestamp: Date.now(),
    });

    let responseContent = '';
    let responseToolCalls: ToolCall[] | undefined;
    let resumedToolBatch = false;
    /** 本轮 LLM 调用的 span；tracer 缺省时为 undefined */
    let llmSpan: Span | undefined;
    if (i === 0 && options.resumeToolCalls && options.resumeToolCalls.length > 0) {
      // after_llm checkpoint 已保存模型响应；直接执行原工具批次，避免再次请求模型生成不同调用。
      responseToolCalls = options.resumeToolCalls;
      resumedToolBatch = true;
    } else {
      const llmStartedAt = Date.now();
      // 请求快照：记录必须固定「模型当时看到的内容」，不能引用之后还会 push 的数组
      const requestMessages = snapshotMessages(messages);
      const toolNames = toolSchemas.map(schema => schema.function.name);
      const requestHash = computeLLMRequestHash(llmConfig.model, requestMessages, toolNames);
      let usage: StreamChunk['usage'];
      try {
        // 流式调用 LLM，边接收边发射文本增量
        const accumulator = new ToolCallAccumulator();
        const streamFn = options.llmStream ?? streamLLM;
        llmSpan = ctx.tracer?.startSpan('llm.call', {
          model: llmConfig.model,
          iteration,
          messages: messages.length,
        });
        for await (const chunk of streamFn(llmConfig, messages, toolSchemas, ctx.signal)) {
          if (chunk.text) {
            responseContent += chunk.text;
            ctx.emitEvent({
              type: 'text_delta',
              delta: chunk.text,
              timestamp: Date.now(),
            });
          } else if (chunk.toolCall) {
            accumulator.add(chunk);
          } else if (chunk.usage) {
            usage = chunk.usage;
          }
        }

        const toolCalls = accumulator.getToolCalls();
        if (toolCalls.length > 0) {
          responseToolCalls = toolCalls as ToolCall[];
        }
        llmSpan?.end({ status: 'ok', attrs: { toolCalls: toolCalls.length } });
        await persistLLMCall(ctx, options, {
          iteration,
          model: llmConfig.model,
          requestHash,
          messages: requestMessages,
          tools: toolNames,
          response: { content: responseContent, toolCalls: responseToolCalls },
          usage,
          durationMs: Date.now() - llmStartedAt,
          status: 'ok',
        });
      } catch (error) {
        llmSpan?.end({
          status: error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'error',
        });
        await persistLLMCall(ctx, options, {
          iteration,
          model: llmConfig.model,
          requestHash,
          messages: requestMessages,
          tools: toolNames,
          response: { content: responseContent || null },
          usage,
          durationMs: Date.now() - llmStartedAt,
          status: error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'error',
          error,
        });
        // LLM 调用失败
        if (error instanceof Error && error.name === 'AbortError') {
          ctx.emitEvent({
            type: 'stopped',
            timestamp: Date.now(),
          });
          return {
            result: '[stopped]',
            messages,
            stopReason: 'stopped',
            iteration,
          };
        }
        throw error;
      }
    }

    if (!resumedToolBatch) {
      const response = {
        role: 'assistant' as const,
        content: responseContent,
        tool_calls: responseToolCalls,
      };

      // 将 LLM 响应添加到消息历史
      const assistantMsg: ChatMessage = {
        role: 'assistant',
        content: response.content,
        tool_calls: response.tool_calls,
      };
      messages.push(assistantMsg);
      await options.onMessage?.(assistantMsg);

      await options.onBoundary?.({
        phase: 'after_llm',
        iteration,
        nextAction: responseToolCalls && responseToolCalls.length > 0 ? 'continue' : 'complete',
        pendingToolCalls: responseToolCalls ?? [],
      });
    }

    // 处理响应
    if (responseToolCalls && responseToolCalls.length > 0) {
      // 有工具调用：按批次执行（批内并发、批间串行），结果按 tool_calls 原顺序入历史
      const results = new Map<string, string>();
      let stopped = false;

      for (const batch of planBatches(responseToolCalls, tools)) {
        // 每批执行前检查取消状态
        if (ctx.signal.aborted) {
          stopped = true;
          break;
        }
        const batchResults = await Promise.all(batch.map(call =>
          executeToolCall(call, tools, ctx, options)
        ));
        batch.forEach((call, j) => results.set(call.id, batchResults[j]));
      }

      // 每个 tool_call 都必须有对应的 tool 消息，否则下次请求会被 API 拒绝；
      // 中断时未执行的调用补"已取消"
      for (const call of responseToolCalls) {
        // 每个模型工具调用都要有配对结果消息；未执行项写入取消结果以保持对话格式可恢复。
        const toolMessage = {
          role: 'tool',
          tool_call_id: call.id,
          content: results.get(call.id) ?? CANCELLED_RESULT,
        } satisfies ChatMessage;
        messages.push(toolMessage);
        await options.onMessage?.(toolMessage);
      }

      if (stopped) {
        ctx.emitEvent({
          type: 'stopped',
          timestamp: Date.now(),
        });
        return {
          result: '[stopped]',
          messages,
          stopReason: 'stopped',
          iteration,
        };
      }

      await options.onBoundary?.({
        phase: 'after_tools',
        iteration,
        nextAction: 'continue',
        pendingToolCalls: [],
      });
    } else {
      // 没有工具调用：认为是最终回答
      const answer = responseContent || '';

      ctx.emitEvent({
        type: 'assistant',
        message: answer,
        timestamp: Date.now(),
      });

      ctx.emitEvent({
        type: 'done',
        result: answer,
        timestamp: Date.now(),
      });

      return {
        result: answer,
        messages,
        stopReason: 'completed',
        iteration,
      };
    }

    if (i + 1 >= maxIterations && (options.pauseOnBudget ?? false)) {
      return {
        result: '',
        messages,
        stopReason: 'paused',
        iteration,
      };
    }
  }

  // 达到最大迭代次数
  const finalMessage = `达到最大迭代次数 ${maxIterations}，任务未完成`;
  ctx.emitEvent({
    type: 'assistant',
    message: finalMessage,
    timestamp: Date.now(),
  });

  return {
    result: finalMessage,
    messages,
    stopReason: 'max_iterations',
    iteration: (options.startIteration ?? 0) + maxIterations,
  };
}

/**
 * 落一条 LLM 调用记录（回放素材）。
 *
 * 只在有 TaskStore 时生效：交互式会话没有持久任务，不需要回放。
 * 记录失败只影响回放能力，不允许打断任务本身。
 */
async function persistLLMCall(
  ctx: ToolContext,
  options: AgentLoopOptions,
  input: {
    iteration: number;
    model: string;
    requestHash: string;
    messages: ChatMessage[];
    tools: string[];
    response: LLMCallRecord['response'];
    usage?: StreamChunk['usage'];
    durationMs: number;
    status: LLMCallRecord['status'];
    error?: unknown;
  },
): Promise<void> {
  const store = ctx.taskStore;
  if (!store || options.recordLLMCalls === false) return;
  try {
    await store.saveLLMCall({
      id: randomUUID(),
      traceId: ctx.tracer?.traceId,
      taskId: ctx.taskId,
      sessionId: ctx.sessionId,
      iteration: input.iteration,
      model: input.model,
      requestHash: input.requestHash,
      messages: snapshotMessages(input.messages),
      tools: input.tools,
      response: input.response,
      promptTokens: input.usage?.promptTokens,
      completionTokens: input.usage?.completionTokens,
      durationMs: input.durationMs,
      status: input.status,
      error: input.error instanceof Error
        ? input.error.message
        : input.error === undefined
          ? undefined
          : String(input.error),
      createdAt: Date.now(),
    });
  } catch {
    // 记录失败不影响任务；回放时缺一条会有告警
  }
}

/**
 * 执行单个工具调用
 */
async function executeToolCall(
  call: ToolCall,
  tools: Tool[],
  ctx: ToolContext,
  options: AgentLoopOptions,
): Promise<string> {
  const startTime = Date.now();
  const callId = call.id;
  // 工具 span 在参数解析前就开：权限拒绝、工具缺失同样值得留痕
  const span = ctx.tracer?.startSpan('tool.call', {
    tool: call.function.name,
    callId,
  });

  /** 工具结局：ok / error（工具异常或参数错误）/ denied（权限拒绝）/ cancelled（中断）/ mock（回放用记录结果） */
  const emitResult = (tool: string, result: string, status = 'ok'): string => {
    span?.end({
      status: status === 'cancelled' ? 'cancelled' : status === 'ok' || status === 'mock' ? 'ok' : 'error',
      attrs: { outcome: status },
    });
    metrics.inc('tool_calls_total', '工具调用次数', { tool, status });
    metrics.observe('tool_duration_ms', '工具执行耗时', Date.now() - startTime, { tool });
    ctx.emitEvent({
      type: 'tool_result',
      tool,
      result: result.slice(0, 500), // 截断过长的结果
      duration: Date.now() - startTime,
      callId,
      spanId: span?.id,
      timestamp: Date.now(),
    });
    return result;
  };

  // 查找工具
  const tool = tools.find(t => t.name === call.function.name);

  if (!tool) {
    return emitResult(call.function.name, `工具未找到: ${call.function.name}`, 'error');
  }

  // 解析参数
  let args: any;
  try {
    args = JSON.parse(call.function.arguments);
  } catch (error) {
    return emitResult(tool.name, `参数解析失败: ${call.function.arguments}`, 'error');
  }

  // 回放 mock 模式：不执行工具，直接用记录下来的结果（不再产生副作用）
  if (options.toolMock) {
    const mocked = options.toolMock(call.id, tool.name);
    if (mocked !== undefined) {
      ctx.emitEvent({
        type: 'tool_start',
        tool: tool.name,
        args,
        callId,
        spanId: span?.id,
        timestamp: Date.now(),
      });
      await options.onToolCallStart?.(call, tool.name, args);
      await options.onToolCallComplete?.(call, tool.name, mocked);
      return emitResult(tool.name, mocked, 'mock');
    }
  }

  // 权限检查
  if (ctx.permissionCheck) {
    const allowed = await ctx.permissionCheck(tool, args, call.id);
    if (!allowed) {
      return emitResult(tool.name, `[权限拒绝] 工具 ${tool.name} 需要用户授权`, 'denied');
    }
  }

  // 执行前再次检查取消状态
  if (ctx.signal.aborted) {
    return emitResult(tool.name, CANCELLED_RESULT, 'cancelled');
  }

  // 发射工具开始事件
  ctx.emitEvent({
    type: 'tool_start',
    tool: tool.name,
    args,
    callId,
    spanId: span?.id,
    timestamp: Date.now(),
  });
  await options.onToolCallStart?.(call, tool.name, args);

  // 执行工具
  try {
    const result = await tool.handler(args, {
      ...ctx,
      toolCallId: call.id,
    });
    await options.onToolCallComplete?.(call, tool.name, result);
    return emitResult(tool.name, result);
  } catch (error) {
    const errorMsg = error instanceof Error
      ? `工具执行失败: ${error.message}`
      : `工具执行失败: ${String(error)}`;
    await options.onToolCallComplete?.(call, tool.name, errorMsg);
    return emitResult(tool.name, errorMsg, 'error');
  }
}
