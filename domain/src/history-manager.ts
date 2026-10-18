/**
 * 消息历史管理器
 *
 * 三层策略：
 * 1. 第一层：清理冗长的 tool output（日志、API 返回、查询结果等）
 * 2. 第二层：将旧对话合并成 Anchor（结构化状态快照）
 * 3. 第三层：激进摘要（极端情况，丢弃细节保留核心）
 */

import type { ChatMessage, LLMConfig } from './types';
import { callLLM } from './llm';
import { AnchorManager, type AnchorSnapshot, type ConversationAnchor } from './anchor';
import { CompressionTrigger, type SessionHealth } from './compression-trigger';
import {
  extractEvidenceFromMessages,
  extractEvidenceFromToolResult,
  hashCoveredMessage,
  renderEvidenceEnvelope,
} from './evidence';

// ============ 配置 ============

export interface HistoryConfig {
  enabled?: boolean;               // 是否启用历史管理（默认 true）
  maxTokens?: number;              // 最大 token 数（默认 200000）
  maxToolOutputLength?: number;    // 单个工具输出最大长度（默认 1000 字符）
  keepRecentMessages?: number;     // 保留最近 N 条消息不压缩（默认 10）
  compressionThreshold?: number;   // 触发第二层压缩的阈值（默认 150000）
  aggressiveThreshold?: number;    // 触发第三层激进压缩的阈值（默认 180000）
}

const DEFAULT_CONFIG: Required<HistoryConfig> = {
  enabled: true,
  maxTokens: 200_000,
  maxToolOutputLength: 1000,
  keepRecentMessages: 10,
  compressionThreshold: 150_000,
  aggressiveThreshold: 180_000,
};

/** 一次上下文准备的结果：发送副本 + 需要持久化的锚点 */
export interface PreparedContext {
  send: ChatMessage[];
  anchor: AnchorSnapshot | null;
  level: 0 | 1 | 2 | 3;
  health: SessionHealth;
  changed: boolean;
  /** 持久化的锚点与当前 transcript 对不上 */
  stale: boolean;
  tokensBefore: number;
  tokensAfter: number;
}

// ============ Token 估算 ============

/**
 * 粗略估算消息的 token 数
 * 规则：1 token ≈ 4 个字符（英文）或 1.5 个中文字符
 */
export function estimateTokens(messages: ChatMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    const content = msg.content || '';
    // 中文字符数
    const chineseChars = (content.match(/[一-龥]/g) || []).length;
    // 总字符数
    const totalChars = content.length;
    // 英文字符数
    const englishChars = totalChars - chineseChars;

    // 估算：中文 1.5 字符/token，英文 4 字符/token
    total += Math.ceil(chineseChars / 1.5 + englishChars / 4);

    // tool_calls 的 token
    if (msg.tool_calls) {
      total += msg.tool_calls.length * 50; // 每个 tool call 约 50 tokens
    }
  }
  return total;
}

// ============ 第一层：清理冗长输出 ============

/**
 * 检测内容类型
 */
function detectContentType(content: string): 'log' | 'json' | 'code' | 'query-result' | 'normal' {
  // 日志特征：时间戳、日志级别、堆栈跟踪
  if (/(\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2}|INFO|ERROR|DEBUG|WARN)/i.test(content)) {
    return 'log';
  }

  // JSON 数据
  if ((content.trim().startsWith('{') && content.trim().endsWith('}')) ||
      (content.trim().startsWith('[') && content.trim().endsWith(']'))) {
    try {
      JSON.parse(content);
      return 'json';
    } catch {
      // 不是有效 JSON
    }
  }

  // 代码特征：多行且包含常见语法
  if (content.includes('\n') && /\b(function|class|const|let|var|import|export|def|async)\b/.test(content)) {
    return 'code';
  }

  // 查询结果：表格、多行数据
  if (content.includes('|') || /\n.+\n.+\n/.test(content)) {
    return 'query-result';
  }

  return 'normal';
}

/**
 * 截断内容并添加说明
 */
function truncateContent(
  content: string,
  maxLength: number,
  type: 'log' | 'json' | 'code' | 'query-result' | 'normal',
  hint: { callId?: string; toolName?: string; lookupAvailable?: boolean } = {},
): string {
  if (content.length <= maxLength) {
    return content;
  }

  const truncated = content.slice(0, maxLength);
  const remaining = content.length - maxLength;

  const typeDescriptions: Record<string, string> = {
    log: '日志',
    json: 'JSON 数据',
    code: '代码',
    'query-result': '查询结果',
    normal: '内容',
  };

  // 告诉模型怎么拿回全文；没有注册 lookup_history 时不写这个提示
  let lookupHint = '';
  if (hint.lookupAvailable !== false) {
    if (hint.callId) {
      lookupHint = `。需要全文请调用 lookup_history，参数 call_id="${hint.callId}"`;
    } else if (hint.toolName) {
      lookupHint = `。需要全文请调用 lookup_history，参数 tool_name="${hint.toolName}"`;
    }
  }

  return `${truncated}\n\n[${typeDescriptions[type]}已截断，省略 ${remaining} 字符${lookupHint}]`;
}

/**
 * 第一层压缩：清理冗长的 tool output
 *
 * @param exemptCallIds 下一轮豁免截断的 tool call id（lookup_history 刚回捞的结果）
 */
export function compressToolOutputs(
  messages: ChatMessage[],
  config: HistoryConfig = {},
  exemptCallIds?: Set<string>,
): ChatMessage[] {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  // 建立 callId -> 工具名 的映射，截断提示里可以直接给出 call_id
  const toolNames = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.tool_calls) {
      for (const call of msg.tool_calls) {
        toolNames.set(call.id, call.function.name);
      }
    }
  }

  const result: ChatMessage[] = [];

  for (const msg of messages) {
    if (msg.role === 'tool' && msg.content) {
      // 刚被 lookup_history 回捞过的结果：本轮保留全文，豁免一次
      if (msg.tool_call_id && exemptCallIds?.has(msg.tool_call_id)) {
        result.push(msg);
        continue;
      }

      const type = detectContentType(msg.content);
      const toolName = msg.tool_call_id ? toolNames.get(msg.tool_call_id) : undefined;

      // 错误证据不能按普通内容截断：换成保留关键现场的信封
      const evidence = extractEvidenceFromToolResult(msg.content, {
        callId: msg.tool_call_id,
        toolName,
      });
      if (evidence.length > 0 && msg.content.length > cfg.maxToolOutputLength) {
        result.push({ ...msg, content: renderEvidenceEnvelope(evidence[0]) });
        continue;
      }

      const compressed = truncateContent(msg.content, cfg.maxToolOutputLength, type, {
        callId: msg.tool_call_id,
        toolName,
        lookupAvailable: cfg.enabled,
      });

      result.push({
        ...msg,
        content: compressed,
      });
    } else {
      result.push(msg);
    }
  }

  return result;
}

// ============ 第二层：对话状态 Anchor ============

/**
 * 第二层压缩：将旧对话合并成 Anchor（结构化状态）
 */
export async function compressWithAnchor(
  messages: ChatMessage[],
  llmConfig: LLMConfig,
  config: HistoryConfig = {},
  signal?: AbortSignal
): Promise<ChatMessage[]> {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  // 如果消息数不多，不需要压缩
  if (messages.length <= cfg.keepRecentMessages) {
    return messages;
  }

  // 检查 token 数
  const tokens = estimateTokens(messages);
  if (tokens < cfg.compressionThreshold) {
    return messages;
  }

  const anchorManager = new AnchorManager();

  // 保留最近的消息
  const recentMessages = messages.slice(-cfg.keepRecentMessages);
  const oldMessages = messages.slice(0, -cfg.keepRecentMessages);

  // 查找系统消息（保留）
  const systemMessages = oldMessages.filter(msg => msg.role === 'system');
  const nonSystemMessages = oldMessages.filter(msg => msg.role !== 'system');

  // 如果旧消息不多，直接返回
  if (nonSystemMessages.length === 0) {
    return messages;
  }

  // 检查是否已有 Anchor
  const existingAnchorMsg = systemMessages.find(msg =>
    msg.content?.includes('[对话状态 v')
  );

  let anchorMessage: ChatMessage;

  if (existingAnchorMsg) {
    // 提取现有 Anchor
    const existingAnchor = anchorManager.extractAnchorFromMessage(existingAnchorMsg);

    if (existingAnchor) {
      // 计算需要更新的新消息
      const newMessagesStart = existingAnchor.metadata.coverRange.endIndex;
      const newMessagesToCompress = messages.slice(newMessagesStart, -cfg.keepRecentMessages);

      if (newMessagesToCompress.length > 5) {
        // 有足够的新消息，执行增量更新
        const updatedAnchor = await anchorManager.updateAnchor(
          existingAnchor,
          newMessagesToCompress,
          newMessagesStart,
          messages.length - cfg.keepRecentMessages,
          llmConfig,
          signal
        );
        anchorMessage = anchorManager.anchorToSystemMessage(updatedAnchor);
      } else {
        // 新消息太少，复用旧 Anchor
        anchorMessage = existingAnchorMsg;
      }
    } else {
      // 解析失败，重新生成
      const anchor = await anchorManager.createAnchor(
        nonSystemMessages,
        0,
        nonSystemMessages.length,
        llmConfig,
        signal
      );
      anchorMessage = anchorManager.anchorToSystemMessage(anchor);
    }
  } else {
    // 首次生成 Anchor
    const anchor = await anchorManager.createAnchor(
      nonSystemMessages,
      0,
      nonSystemMessages.length,
      llmConfig,
      signal
    );
    anchorMessage = anchorManager.anchorToSystemMessage(anchor);
  }

  // 构建新的消息历史
  const otherSystemMessages = systemMessages.filter(
    msg => !msg.content?.includes('[对话状态 v')
  );

  return [
    ...otherSystemMessages,    // 其他系统消息
    anchorMessage,             // Anchor 消息
    ...recentMessages,         // 最近的消息
  ];
}

// ============ 第三层：激进摘要（极端情况）============

/**
 * 第三层压缩：激进摘要
 *
 * 触发条件：Anchor 压缩后仍然超过 aggressiveThreshold
 *
 * 策略：
 * - 将 Anchor 进一步压缩为超简化摘要
 * - 只保留最核心的信息
 * - 减少 keepRecentMessages 数量
 */
export async function compressAggressively(
  messages: ChatMessage[],
  llmConfig: LLMConfig,
  config: HistoryConfig = {},
  signal?: AbortSignal
): Promise<ChatMessage[]> {
  const cfg = { ...DEFAULT_CONFIG, ...config };

  // 提取 Anchor
  const anchorMsg = messages.find(msg =>
    msg.role === 'system' && msg.content?.includes('[对话状态 v')
  );

  if (!anchorMsg || !anchorMsg.content) {
    // 没有 Anchor：保留 system 和最近消息，不能把 system prompt 一起丢掉
    const keep = Math.max(3, Math.floor(cfg.keepRecentMessages / 2));
    const systems = messages.filter(msg => msg.role === 'system');
    const recent = messages.filter(msg => msg.role !== 'system').slice(-keep);
    return [...systems, ...recent];
  }

  // 使用 LLM 压缩 Anchor 为超简化摘要
  const prompt = `将以下对话状态压缩为超简化摘要（不超过 300 字）。

原始状态：
${anchorMsg.content}

要求：
1. 只保留最关键的信息
2. 用户意图：一句话
3. 已排除方案：列举（这个最重要，不能丢）
4. 当前状态：一句话
5. 下一步：一句话

输出格式：
[极简摘要]
意图: xxx
已排除: xxx, xxx
状态: xxx
下一步: xxx`;

  const response = await callLLM(
    llmConfig,
    [
      { role: 'system', content: '你是摘要压缩专家，擅长提取核心信息。' },
      { role: 'user', content: prompt }
    ],
    [],
    signal
  );

  const summary = response.content || '[压缩失败]';

  // 构建极简消息历史
  const systemMessages = messages.filter(
    msg => msg.role === 'system' && !msg.content?.includes('[对话状态 v')
  );

  // 只保留最近 3-5 条消息
  const keepRecent = Math.max(3, Math.floor(cfg.keepRecentMessages / 2));
  const recentMessages = messages.slice(-keepRecent);

  return [
    ...systemMessages,
    { role: 'system', content: summary },
    ...recentMessages
  ];
}

// ============ 统一管理接口 ============

export class HistoryManager {
  private config: Required<HistoryConfig>;
  private compressionHistory: Array<{ level: number; timestamp: number }> = [];
  private trigger: CompressionTrigger;
  /** 下一次 L1 压缩时豁免截断的 tool call id（一次性） */
  private exemptCallIds = new Set<string>();

  constructor(
    config: HistoryConfig = {},
    private readonly anchorManager: AnchorManager = new AnchorManager(),
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.trigger = new CompressionTrigger(this.config.maxTokens);
  }

  /**
   * 检查是否需要压缩（智能判断）
   */
  shouldCompress(messages: ChatMessage[]): boolean {
    const health = this.trigger.evaluate(messages);
    return health.shouldCompress;
  }

  /**
   * 获取会话健康状况
   */
  getSessionHealth(messages: ChatMessage[]): SessionHealth {
    return this.trigger.evaluate(messages);
  }

  /**
   * 获取当前 token 使用情况
   */
  getTokenUsage(messages: ChatMessage[]): {
    tokens: number;
    maxTokens: number;
    percentage: number;
    needsCompression: boolean;
  } {
    const tokens = estimateTokens(messages);
    return {
      tokens,
      maxTokens: this.config.maxTokens,
      percentage: (tokens / this.config.maxTokens) * 100,
      needsCompression: tokens >= this.config.compressionThreshold,
    };
  }

  /**
   * 增量准备发送上下文：优先复用持久化锚点，只对新增的 delta 做摘要。
   */
  async prepareContext(
    fullMessages: ChatMessage[],
    savedAnchor: AnchorSnapshot | null,
    llmConfig: LLMConfig,
    signal?: AbortSignal,
  ): Promise<PreparedContext> {
    const cfg = this.config;
    const systems = fullMessages.filter((m) => m.role === 'system');
    const nonSystem = fullMessages.filter((m) => m.role !== 'system');
    const tokensBefore = estimateTokens(fullMessages);
    const validated = savedAnchor ? this.validateAnchor(savedAnchor, nonSystem) : null;
    const stale = Boolean(savedAnchor && !validated);
    let anchor = validated;

    const anchorMessage = (current: AnchorSnapshot): ChatMessage =>
      this.anchorManager.anchorToSystemMessage(current.state);
    const compose = (current: AnchorSnapshot | null, tail: ChatMessage[]): ChatMessage[] => [
      ...systems,
      ...(current ? [anchorMessage(current)] : []),
      ...tail,
    ];

    let send = compose(anchor, nonSystem.slice(anchor?.coverage.to ?? 0));
    let health = this.trigger.evaluate(send);

    if (!health.shouldCompress) {
      return {
        send,
        anchor,
        level: 0,
        health,
        changed: false,
        stale,
        tokensBefore,
        tokensAfter: estimateTokens(send),
      };
    }

    // L1：只清 tail 的工具输出
    send = compressToolOutputs(send, cfg, this.exemptCallIds);
    this.exemptCallIds.clear();
    const covered = anchor?.coverage.to ?? 0;
    const tailStart = systems.length + (anchor ? 1 : 0);
    const truncatedTail = send.slice(tailStart);
    let tailForSend = truncatedTail;
    let level: 0 | 1 | 2 | 3 = 1;
    let changed = false;
    health = this.trigger.evaluate(send);

    if (health.shouldCompress) {
      const target = Math.max(covered, nonSystem.length - cfg.keepRecentMessages);

      if (target > covered) {
        const delta = nonSystem.slice(covered, target);
        try {
          const evidence = extractEvidenceFromMessages(delta);
          const state = anchor
            ? await this.anchorManager.updateAnchor(
                anchor.state,
                delta,
                covered,
                target,
                llmConfig,
                signal,
                evidence,
              )
            : await this.anchorManager.createAnchor(
                delta,
                0,
                delta.length,
                llmConfig,
                signal,
                evidence,
              );

          const last = nonSystem[target - 1];
          anchor = {
            version: (anchor?.version ?? 0) + 1,
            coverage: {
              from: 0,
              to: target,
              ...(last ? { lastHash: hashCoveredMessage(last) } : {}),
            },
            state,
            tokensBefore,
            updatedAt: Date.now(),
          };
          // 用 L1 后的 tail 重建，避免把刚清掉的长输出又带回来
          tailForSend = truncatedTail.slice(target - covered);
          send = compose(anchor, tailForSend);
          level = 2;
          changed = true;
          health = this.trigger.evaluate(send);
        } catch (error) {
          // 摘要失败不能毁掉本轮：退回 L1 的发送副本，下一轮再试
          console.warn('Anchor update failed; falling back to L1 context:', error);
          return {
            send,
            anchor,
            level: 1,
            health,
            changed: false,
            stale,
            tokensBefore,
            tokensAfter: estimateTokens(send),
          };
        }
      }
    }

    // L3：只压锚点结构，证据不丢
    if (health.shouldCompress) {
      if (anchor) {
        const state = this.anchorManager.compactAnchor(anchor.state);
        anchor = { ...anchor, version: anchor.version + 1, state, updatedAt: Date.now() };
        send = compose(anchor, tailForSend);
        level = 3;
        changed = true;
      } else {
        const keep = Math.max(3, Math.floor(cfg.keepRecentMessages / 2));
        send = [...systems, ...truncatedTail.slice(-keep)];
        level = 3;
      }
      health = this.trigger.evaluate(send);
    }

    const tokensAfter = estimateTokens(send);
    return {
      send,
      anchor: anchor ? { ...anchor, tokensAfter } : null,
      level,
      health,
      changed,
      stale,
      tokensBefore,
      tokensAfter,
    };
  }

  private validateAnchor(anchor: AnchorSnapshot, nonSystem: ChatMessage[]): AnchorSnapshot | null {
    const to = anchor.coverage?.to ?? 0;
    if (!Number.isFinite(to) || to <= 0 || to > nonSystem.length) return null;
    if (anchor.coverage.lastHash) {
      const last = nonSystem[to - 1];
      if (!last || hashCoveredMessage(last) !== anchor.coverage.lastHash) return null;
    }
    return anchor;
  }

  /**
   * 执行三层压缩（智能决策）
   *
   * 策略：
   * 1. 评估会话健康状况
   * 2. 根据紧急程度和具体问题决定压缩层级
   * 3. 执行相应的压缩策略
   *
   * @returns { compressed, level, health, warning? } 压缩结果、层级、健康状况、可选警告
   */
  async compress(
    messages: ChatMessage[],
    llmConfig: LLMConfig,
    signal?: AbortSignal
  ): Promise<{
    compressed: ChatMessage[];
    level: number;
    health: SessionHealth;
    warning?: string;
  }> {
    // 评估会话健康
    const health = this.trigger.evaluate(messages);

    if (!health.shouldCompress) {
      return {
        compressed: messages,
        level: 0,
        health
      };
    }

    const originalTokens = estimateTokens(messages);
    let compressed = messages;
    let level = 0;
    let warning: string | undefined;

    // 根据健康状况决定层级
    const targetLevel = this.trigger.decideLevel(health);

    // 第一层：总是执行
    compressed = compressToolOutputs(messages, this.config, this.exemptCallIds);
    this.exemptCallIds.clear();
    level = 1;

    // 如果需要更高层级
    if (targetLevel >= 2) {
      // 第二层：Anchor 状态快照
      compressed = await compressWithAnchor(compressed, llmConfig, this.config, signal);
      level = 2;
    }

    if (targetLevel >= 3) {
      // 第三层：激进摘要
      compressed = await compressAggressively(compressed, llmConfig, this.config, signal);
      level = 3;

      // 记录第三层触发
      this.compressionHistory.push({ level: 3, timestamp: Date.now() });

      // 检查是否频繁触发第三层（退场信号）
      const recentLevel3 = this.compressionHistory.filter(
        h => h.level === 3 && Date.now() - h.timestamp < 300000 // 最近 5 分钟
      );

      if (recentLevel3.length >= 2) {
        warning = 'session-too-long';
      }
    }

    return {
      compressed,
      level,
      health,
      warning
    };
  }

  /**
   * 让某次工具结果在下一轮 L1 压缩时豁免一次截断。
   * 用于 lookup_history 刚回捞出来的完整内容。
   */
  exemptToolResult(callId: string): void {
    if (callId) this.exemptCallIds.add(callId);
  }

  /**
   * 仅执行第一层压缩（快速，不需要 LLM）
   */
  compressQuick(messages: ChatMessage[]): ChatMessage[] {
    const compressed = compressToolOutputs(messages, this.config, this.exemptCallIds);
    this.exemptCallIds.clear();
    return compressed;
  }
}
