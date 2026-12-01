/**
 * LLM 回放
 *
 * 把 `llm_calls` 里的记录重新喂给同一个 ReAct 循环：
 *  - LLM：不再请求模型，按记录返回响应；请求 hash 与记录不一致时记一条告警；
 *  - 工具：`re-execute` 真跑（默认，用来验证工具行为是否可复现），
 *    `mock` 直接用记录结果（纯轨迹回放，不产生副作用）。
 *
 * 回放本身不写任何持久化数据，因此可以反复执行、对比两次的轨迹。
 */

import { computeLLMRequestHash } from '../tasks/llm-calls';
import type { LLMCallRecord } from '../tasks/llm-calls';
import type { LLMStreamFn } from '../loop';
import type { ChatMessage, LLMConfig, ToolSchema } from '../types';
import type { StreamChunk } from '../llm';

/** re-execute：真跑工具；mock：用记录结果代替工具执行 */
export type ReplayToolMode = 're-execute' | 'mock';

export interface ReplayOptions {
  /** 缺省 re-execute */
  mode?: ReplayToolMode;
  /** 回放的最大轮次；缺省与正常任务一致 */
  maxIterations?: number;
}

/** 回放里的一次 LLM 请求（来自记录） */
export interface ReplayStep {
  /** 第几次调用（0 基） */
  index: number;
  /** 记录时的任务轮次（1 基） */
  iteration: number;
  requestHash: string;
  /** 回放重算的请求 hash 是否与记录一致 */
  matched: boolean;
  text: string;
  toolCalls: Array<{ name: string; arguments: string }>;
  promptTokens?: number;
  completionTokens?: number;
}

export type ReplayDiffKind = 'request-mismatch' | 'missing-record' | 'tool-sequence';

export interface ReplayDiff {
  kind: ReplayDiffKind;
  /** 第几次 LLM 调用（0 基）；tool-sequence 时为 -1 */
  index: number;
  message: string;
  expected?: unknown;
  actual?: unknown;
}

export interface ReplayToolCallStep {
  callId: string;
  tool: string;
  args: unknown;
  mocked: boolean;
}

export interface ReplayResult {
  taskId: string;
  mode: ReplayToolMode;
  /** 没有 diff 且工具序列与原始执行一致 */
  matched: boolean;
  steps: ReplayStep[];
  /** 回放实际发生的工具调用（按执行顺序） */
  toolCalls: ReplayToolCallStep[];
  /** 原始执行记录里的工具调用序列，便于人工对比 */
  expectedToolCalls: string[];
  diffs: ReplayDiff[];
  /** 回放得到的最终回答或停止原因文本 */
  result: string;
  stopReason: string;
  durationMs: number;
}

/** 工具调用的人类可读形态：`name(args)`；未知参数用 {} 兜底 */
export function describeToolCall(tool: string, args: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(args ?? {});
  } catch {
    serialized = '[unserializable]';
  }
  return `${tool}(${serialized})`;
}

/**
 * 一次回放的模型侧：按顺序消费记录，并收集回放轨迹。
 * 每次回放新建一个实例，游标与统计不跨次复用。
 */
export class ReplaySession {
  readonly steps: ReplayStep[] = [];
  readonly diffs: ReplayDiff[] = [];
  private cursor = 0;
  /** 记录里出现过的工具结果：callId -> 工具输出 */
  private readonly toolResults = new Map<string, string>();

  constructor(
    readonly records: LLMCallRecord[],
    readonly mode: ReplayToolMode,
  ) {
    // 工具结果藏在「下一次请求的 messages」里：role=tool 且带 tool_call_id 的那条
    for (const record of records) {
      for (const message of record.messages) {
        if (message.role === 'tool' && message.tool_call_id && typeof message.content === 'string') {
          this.toolResults.set(message.tool_call_id, message.content);
        }
      }
    }
  }

  /** 记录侧的工具调用序列，用于和回放实际轨迹对比 */
  get recordedToolCalls(): string[] {
    return this.records.flatMap((record) =>
      (record.response.toolCalls ?? []).map((call) =>
        describeToolCall(call.function.name, parseArgs(call.function.arguments)),
      ),
    );
  }

  /** 与 streamLLM 同签名，直接替换给 agentLoop */
  llmStream: LLMStreamFn = (config, messages, tools) => this.replay(config, messages, tools);

  /** mock 模式下给 loop 用的记录结果；没有记录时返回占位串而不是真执行 */
  toolResultFor(callId: string): string | undefined {
    const recorded = this.toolResults.get(callId);
    if (recorded !== undefined) return recorded;
    if (this.mode === 'mock') return `[replay] 未记录的工具结果（callId=${callId}）`;
    return undefined;
  }

  private async *replay(
    config: LLMConfig,
    messages: ChatMessage[],
    tools: ToolSchema[],
  ): AsyncGenerator<StreamChunk> {
    const index = this.cursor++;
    const record = this.records[index];
    if (!record) {
      this.diffs.push({
        kind: 'missing-record',
        index,
        message: `回放需要第 ${index + 1} 次 LLM 调用，但没有更多记录`,
      });
      throw new ReplayError(`回放缺少第 ${index + 1} 次 LLM 调用记录`);
    }

    const requestHash = computeLLMRequestHash(
      config.model,
      messages,
      tools.map((tool) => tool.function.name),
    );
    const matched = requestHash === record.requestHash;
    if (!matched) {
      this.diffs.push({
        kind: 'request-mismatch',
        index,
        message: `第 ${index + 1} 次 LLM 调用的请求与记录不一致（上下文或工具集已变化）`,
        expected: record.requestHash,
        actual: requestHash,
      });
    }

    const toolCalls = record.response.toolCalls ?? [];
    this.steps.push({
      index,
      iteration: record.iteration ?? index + 1,
      requestHash,
      matched,
      text: record.response.content ?? '',
      toolCalls: toolCalls.map((call) => ({
        name: call.function.name,
        arguments: call.function.arguments,
      })),
      promptTokens: record.promptTokens,
      completionTokens: record.completionTokens,
    });

    const text = record.response.content ?? '';
    if (text) yield { text };
    // 一次给全量参数：ToolCallAccumulator 会按 index 合并，单一 delta 等价于完整调用
    for (let i = 0; i < toolCalls.length; i++) {
      const call = toolCalls[i];
      yield {
        toolCall: {
          index: i,
          id: call.id,
          name: call.function.name,
          argsDelta: call.function.arguments,
        },
      };
    }
    yield { finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop' };
  }
}

/** 回放过程中记录不完整时抛出，交由调用方决定如何降级 */
export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayError';
  }
}

function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
