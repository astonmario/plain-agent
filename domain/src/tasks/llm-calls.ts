/**
 * LLM 调用记录（回放素材）
 *
 * 每次真正发出的模型请求记一条：请求（messages + 工具名）、响应、耗时与 token。
 * `requestHash` 是「同一个请求」的判据：回放时重算 hash，与记录不一致说明
 * 上下文/system prompt/工具集已经变了，此时回放结论不能直接采信。
 */

import { createHash } from 'node:crypto';
import type { ChatMessage, ToolCall } from '../types';

export interface LLMCallResponse {
  content: string | null;
  toolCalls?: ToolCall[];
}

export interface LLMCallRecord {
  id: string;
  /** 本轮 trace；无 TaskStore 的交互式会话为空 */
  traceId?: string;
  taskId?: string;
  sessionId?: string;
  /** 任务内的轮次序号（从 1 开始），便于按顺序阅读 */
  iteration?: number;
  model: string;
  requestHash: string;
  /** 请求时刻的完整消息快照 */
  messages: ChatMessage[];
  /** 请求时暴露给模型的工具名（顺序敏感） */
  tools: string[];
  response: LLMCallResponse;
  promptTokens?: number;
  completionTokens?: number;
  durationMs: number;
  status: 'ok' | 'error' | 'cancelled';
  error?: string;
  createdAt: number;
}

/**
 * 消息快照：固定字段顺序并剥掉额外属性。
 * 记录的 messages 与 hash 都走这里，保证「记录时」和「回放时」序列化结果可比。
 */
export function snapshotMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    const snapshot: ChatMessage = { role: message.role, content: message.content };
    if (message.tool_call_id !== undefined) snapshot.tool_call_id = message.tool_call_id;
    if (message.tool_calls) {
      snapshot.tool_calls = message.tool_calls.map((call) => ({
        id: call.id,
        type: call.type,
        function: { name: call.function.name, arguments: call.function.arguments },
      }));
    }
    return snapshot;
  });
}

/**
 * 请求指纹：model + messages + 工具名顺序。
 * 只吃请求侧信息，不含时间/随机数，因此同一请求在回放时能算出同一个值。
 */
export function computeLLMRequestHash(
  model: string,
  messages: ChatMessage[],
  toolNames: readonly string[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({ model, messages: snapshotMessages(messages), tools: toolNames }))
    .digest('hex');
}
