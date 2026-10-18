/**
 * 历史追溯工具
 *
 * 当 LLM 需要查看被压缩的工具输出时，可以使用这个工具
 */

import type { Tool, ToolContext, ChatMessage } from '../types.js';

/**
 * 创建历史追溯工具
 *
 * @param getFullMessages 获取完整消息历史的回调
 * @returns Tool
 */
export function createHistoryLookupTool(
  getFullMessages: (taskId?: string) => ChatMessage[]
): Tool {
  return {
    name: 'lookup_history',
    description: '查看被压缩或截断的工具输出原文。优先用 call_id 精确取某次调用；不知道 call_id 时，可用 tool_name（配合 search_text）找最近的几条。',
    schema: {
      type: 'function',
      function: {
        name: 'lookup_history',
        description: '按 call_id 或工具名查看完整工具输出',
        parameters: {
          type: 'object',
          properties: {
            call_id: {
              type: 'string',
              description: '工具调用 id（assistant.tool_calls[].id，推荐）',
            },
            tool_name: {
              type: 'string',
              description: '工具名（如 read_file、bash）；没有 call_id 时使用',
            },
            search_text: {
              type: 'string',
              description: '可选：在工具输出中搜索的文本（如文件名、错误信息）',
            },
            max_results: {
              type: 'number',
              description: '返回最多 N 个结果（默认 3，最多 10）',
            }
          },
        },
      },
    },
    handler: async (args, ctx: ToolContext) => {
      const callId = typeof args.call_id === 'string' ? args.call_id.trim() : '';
      const toolName = typeof args.tool_name === 'string' ? args.tool_name.trim() : '';
      const searchText = typeof args.search_text === 'string' ? args.search_text : '';
      const requested = typeof args.max_results === 'number' ? Math.floor(args.max_results) : 3;
      const maxResults = Math.min(Math.max(requested, 1), 10);

      if (!callId && !toolName) {
        return 'Error: 需要 call_id 或 tool_name 至少一个';
      }

      const fullMessages = getFullMessages(ctx.taskId);

      // 先建立 callId -> 工具名 的索引，避免靠"前一条消息"猜配对
      const callNames = new Map<string, string>();
      for (const msg of fullMessages) {
        if (msg.role === 'assistant' && msg.tool_calls) {
          for (const call of msg.tool_calls) {
            callNames.set(call.id, call.function.name);
          }
        }
      }

      const results: Array<{ index: number; callId?: string; tool: string; content: string }> = [];

      for (let i = 0; i < fullMessages.length; i++) {
        const msg = fullMessages[i];

        if (msg.role !== 'tool' || !msg.content) continue;

        // 优先按 tool_call_id 精确配对；旧数据没有 id 时才回退到"前一条 assistant 只有一个调用"
        let resolvedName = msg.tool_call_id ? callNames.get(msg.tool_call_id) : undefined;
        if (!resolvedName) {
          const prevMsg = fullMessages[i - 1];
          if (prevMsg?.role === 'assistant' && prevMsg.tool_calls && prevMsg.tool_calls.length === 1) {
            resolvedName = prevMsg.tool_calls[0].function.name;
          }
        }

        if (callId) {
          if (msg.tool_call_id !== callId) continue;
        } else if (resolvedName !== toolName) {
          continue;
        }

        if (searchText && !msg.content.includes(searchText)) continue;

        results.push({
          index: i,
          callId: msg.tool_call_id,
          tool: resolvedName || toolName || 'unknown',
          content: msg.content,
        });

        if (results.length >= maxResults) break;
      }

      if (results.length === 0) {
        const target = callId ? `call_id="${callId}"` : `工具 "${toolName}"`;
        return `未找到 ${target} 的工具输出${searchText ? `（包含 "${searchText}"）` : ''}`;
      }

      // 这条回捞结果下一轮不再被 L1 截断（只豁免一次）
      if (ctx.toolCallId) ctx.exemptToolResult?.(ctx.toolCallId);

      let output = `找到 ${results.length} 个匹配的工具输出：\n\n`;

      for (const result of results) {
        const idPart = result.callId ? `，call_id=${result.callId}` : '';
        output += `--- 历史消息 #${result.index}（tool=${result.tool}${idPart}）---\n`;
        output += `完整输出:\n${result.content}\n\n`;
      }

      return output;
    },
    meta: {
      readonly: true,
      concurrent: true,
      dangerous: false,
    },
  };
}

/**
 * 创建历史搜索工具（更灵活的搜索）
 */
export function createHistorySearchTool(
  getFullMessages: (taskId?: string) => ChatMessage[]
): Tool {
  return {
    name: 'search_history',
    description: '在完整的对话历史中搜索内容。可以搜索用户消息、AI 回复、工具输出等。',
    schema: {
      type: 'function',
      function: {
        name: 'search_history',
        description: '在完整对话历史中搜索',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: '搜索关键词',
            },
            message_type: {
              type: 'string',
              enum: ['user', 'assistant', 'tool', 'system', 'all'],
              description: '消息类型（默认 all）',
            },
            max_results: {
              type: 'number',
              description: '最多返回 N 个结果（默认 5）',
            }
          },
          required: ['query'],
        },
      },
    },
    handler: async (args, ctx: ToolContext) => {
      const { query, message_type = 'all', max_results = 5 } = args;

      const fullMessages = getFullMessages(ctx.taskId);
      const results: Array<{ index: number; role: string; content: string }> = [];

      for (let i = 0; i < fullMessages.length; i++) {
        const msg = fullMessages[i];

        // 类型过滤
        if (message_type !== 'all' && msg.role !== message_type) {
          continue;
        }

        // 搜索内容
        const content = msg.content || '';
        if (!content.includes(query)) continue;

        // 添加结果
        results.push({
          index: i,
          role: msg.role,
          content,
        });

        if (results.length >= max_results) break;
      }

      if (results.length === 0) {
        return `未找到包含 "${query}" 的消息`;
      }

      let output = `找到 ${results.length} 条匹配的消息：\n\n`;

      for (const result of results) {
        // 高亮匹配的文本
        const preview = result.content.slice(0, 300);
        const highlighted = preview.replace(
          new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
          (match) => `**${match}**`
        );

        output += `[#${result.index}] [${result.role}]: ${highlighted}`;
        output += result.content.length > 300 ? '...\n\n' : '\n\n';
      }

      return output;
    },
    meta: {
      readonly: true,
      concurrent: true,
      dangerous: false,
    },
  };
}
