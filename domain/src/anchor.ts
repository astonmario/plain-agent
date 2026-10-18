/**
 * 对话状态 Anchor（工作记忆）
 *
 * 叙事层可以被摘要，证据层（错误/失败测试/关键数字/路径/行号）不能被改写。
 */

import type { ChatMessage, LLMConfig } from './types';
import { callLLM } from './llm';
import type { EvidenceEntry } from './evidence';
import { mergeEvidence, renderEvidenceSection } from './evidence';

// ============ Anchor 数据结构 ============

export interface ConversationAnchor {
  /** 2 = 带 evidence 的工作记忆 */
  schemaVersion?: number;

  // 1. 用户意图
  intent: {
    primary: string;           // 主要目标
    secondary?: string[];      // 次要目标
  };

  /** 当前状态（一句话）+ 阻塞项（引用 evidence id） */
  state?: {
    summary?: string;
    blockers?: string[];
  };

  // 2. 已做改动
  changesMade: Array<{
    type: 'file_created' | 'file_modified' | 'file_deleted' | 'command_executed' | 'api_called' | 'other';
    target: string;            // 文件路径、命令、API 端点
    summary: string;           // 简短描述
    timestamp?: number;        // 可选时间戳
  }>;

  // 3. 已做决策
  decisionsTaken: Array<{
    decision: string;          // 决策内容
    reason: string;            // 决策原因
    context?: string;          // 决策背景
  }>;

  // 4. 已排除方案（防止重复尝试）
  excludedApproaches: Array<{
    approach: string;          // 方案描述
    reason: string;            // 排除原因
    context?: string;
    /** 支撑这次排除的错误证据 id */
    evidenceIds?: string[];
    /** 什么新条件下才允许再试 */
    doNotRetryUnless?: string;
    attempts?: number;
  }>;

  // 5. 受保护的错误证据
  evidence?: EvidenceEntry[];

  // 6. 下一步计划
  nextSteps: Array<{
    action: string;            // 行动描述
    priority: 'high' | 'medium' | 'low';
    blockedBy?: string;        // 阻塞原因
  }>;

  // 元数据
  metadata: {
    anchorVersion: number;     // Anchor 版本号
    coverRange: {              // 覆盖的消息范围（非 system 消息下标）
      startIndex: number;
      endIndex: number;
    };
    createdAt: number;
    tokensSaved: number;       // 估算节省的 token 数
  };
}

/** 持久化的锚点快照：state + 它覆盖了哪些原始消息 */
export interface AnchorCoverage {
  from: number;
  to: number;
  lastHash?: string;
  lastMessageId?: number;
}

export interface AnchorSnapshot {
  version: number;
  coverage: AnchorCoverage;
  state: ConversationAnchor;
  tokensBefore?: number;
  tokensAfter?: number;
  updatedAt: number;
}

// ============ Anchor 管理器 ============

export class AnchorManager {
  /**
   * 将消息转换为文本
   */
  private messagesToText(messages: ChatMessage[]): string {
    return messages
      .map(msg => {
        const role = msg.role === 'assistant' ? 'AI' :
                     msg.role === 'user' ? '用户' :
                     msg.role === 'tool' ? '工具' : '系统';

        let content = msg.content || '';

        // 如果是 assistant 消息且有 tool_calls，说明正在调用工具
        if (msg.role === 'assistant' && msg.tool_calls) {
          const toolNames = msg.tool_calls.map(tc => tc.function.name).join(', ');
          content = `[调用工具: ${toolNames}]`;
        }

        // 截断过长叙述；错误证据由 evidence 通道单独提供
        if (content.length > 500) {
          content = content.slice(0, 500) + '...';
        }

        return `[${role}] ${content}`;
      })
      .join('\n\n');
  }

  /**
   * 估算节省的 token 数
   */
  private estimateTokensSaved(originalMessages: ChatMessage[], anchor: ConversationAnchor): number {
    // 粗略估算：原消息 vs Anchor 系统消息
    let originalTokens = 0;
    for (const msg of originalMessages) {
      const content = msg.content || '';
      originalTokens += Math.ceil(content.length / 4);
    }

    const anchorText = JSON.stringify(anchor);
    const anchorTokens = Math.ceil(anchorText.length / 4);

    return Math.max(0, originalTokens - anchorTokens);
  }

  private formatEvidenceForPrompt(evidence: EvidenceEntry[]): string {
    if (evidence.length === 0) return '（系统未抽取到结构化错误证据）';
    return evidence.slice(0, 20).map((entry) => {
      const frame = entry.frames?.[0];
      const position = frame ? ` @ ${frame.file}:${frame.line}` : '';
      const numbers = entry.numbers?.length
        ? ` (${entry.numbers.map((n) => `${n.label}=${n.value}`).join(', ')})`
        : '';
      return `[${entry.id}] ${entry.signature}${position}${numbers}`;
    }).join('\n');
  }

  private normalizeState(raw: unknown): ConversationAnchor['state'] {
    if (!raw || typeof raw !== 'object') return { summary: '', blockers: [] };
    const value = raw as { summary?: unknown; blockers?: unknown };
    return {
      ...(typeof value.summary === 'string' ? { summary: value.summary } : {}),
      ...(Array.isArray(value.blockers)
        ? { blockers: value.blockers.filter((item): item is string => typeof item === 'string') }
        : {}),
    };
  }

  private normalizeExcluded(raw: unknown): ConversationAnchor['excludedApproaches'] {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .filter((item) => typeof item.approach === 'string')
      .map((item) => ({
        approach: item.approach as string,
        reason: typeof item.reason === 'string' ? item.reason : '',
        ...(typeof item.context === 'string' ? { context: item.context } : {}),
        ...(Array.isArray(item.evidenceIds)
          ? { evidenceIds: item.evidenceIds.filter((id): id is string => typeof id === 'string') }
          : {}),
        ...(typeof item.doNotRetryUnless === 'string' ? { doNotRetryUnless: item.doNotRetryUnless } : {}),
        ...(typeof item.attempts === 'number' ? { attempts: item.attempts } : {}),
      }));
  }

  private mergeExcludedApproaches(
    current: ConversationAnchor['excludedApproaches'],
    updated: ConversationAnchor['excludedApproaches'],
  ): ConversationAnchor['excludedApproaches'] {
    const map = new Map<string, ConversationAnchor['excludedApproaches'][number]>();
    for (const item of current) map.set(item.approach, { ...item });
    for (const item of updated) {
      const existing = map.get(item.approach);
      if (!existing) {
        map.set(item.approach, { ...item });
        continue;
      }
      map.set(item.approach, {
        ...existing,
        ...item,
        reason: item.reason || existing.reason,
        evidenceIds: [...new Set([...(existing.evidenceIds ?? []), ...(item.evidenceIds ?? [])])],
        ...(existing.doNotRetryUnless && !item.doNotRetryUnless
          ? { doNotRetryUnless: existing.doNotRetryUnless }
          : {}),
      });
    }
    return [...map.values()];
  }

  /**
   * 构建初始生成 Prompt
   */
  private buildInitialPrompt(conversationText: string, evidenceText: string): string {
    return `分析以下对话，提取结构化状态信息。

对话内容：
${conversationText}

系统已抽取的错误证据（原文，不可改写；excludedApproaches 只能引用这些 id）：
${evidenceText}

请按以下 JSON 格式输出（严格 JSON，不要额外文字）：
{
  "intent": {
    "primary": "主要目标（一句话）",
    "secondary": ["次要目标1", "次要目标2"]
  },
  "state": {
    "summary": "当前状态一句话",
    "blockers": ["E1"]
  },
  "changesMade": [
    {
      "type": "file_created|file_modified|file_deleted|command_executed|api_called|other",
      "target": "具体目标（文件路径、命令等）",
      "summary": "简短描述做了什么"
    }
  ],
  "decisionsTaken": [
    {
      "decision": "决策内容",
      "reason": "为什么这样决策",
      "context": "决策的背景或约束"
    }
  ],
  "excludedApproaches": [
    {
      "approach": "被排除的方案",
      "reason": "为什么排除（尝试失败、不适用、用户拒绝等）",
      "evidenceIds": ["E1"],
      "doNotRetryUnless": "什么新条件下才允许再试"
    }
  ],
  "nextSteps": [
    {
      "action": "下一步要做什么",
      "priority": "high|medium|low"
    }
  ]
}

提取规则：
1. changesMade: 只记录关键操作，忽略琐碎细节
2. excludedApproaches: **非常重要**，记录所有失败尝试、被拒绝的方案；每项必须引用 evidenceIds，没有证据就不要写
3. decisionsTaken: 必须包含"为什么"，不只是"做了什么"
4. nextSteps: 按优先级排序，只保留未完成的
5. 如果某个字段为空，返回空数组 []
6. 不要改写、概括或删除错误原文；错误以系统提供的 evidence 为准

输出纯 JSON：`;
  }

  /**
   * 更新 Prompt 里只放证据的“索引”，避免把 verbatim/excerpt 全量再喂给 LLM
   */
  private anchorForPrompt(anchor: ConversationAnchor): unknown {
    return {
      schemaVersion: anchor.schemaVersion,
      intent: anchor.intent,
      state: anchor.state,
      changesMade: anchor.changesMade,
      decisionsTaken: anchor.decisionsTaken,
      excludedApproaches: anchor.excludedApproaches,
      evidence: (anchor.evidence ?? []).slice(0, 12).map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        status: entry.status,
        signature: entry.signature,
        frames: entry.frames?.slice(0, 3),
        numbers: entry.numbers,
        command: entry.command,
        testName: entry.testName,
        rawRef: entry.rawRef,
      })),
      nextSteps: anchor.nextSteps,
      metadata: anchor.metadata,
    };
  }

  /**
   * 构建增量更新 Prompt
   */
  private buildUpdatePrompt(
    currentAnchor: ConversationAnchor,
    newConversationText: string,
    evidenceText: string,
  ): string {
    return `基于现有状态和新对话，更新结构化状态。

现有状态（Anchor v${currentAnchor.metadata.anchorVersion}）：
${JSON.stringify(this.anchorForPrompt(currentAnchor), null, 2)}

新增对话：
${newConversationText}

系统新抽取的错误证据（原文，不可改写；excludedApproaches 只能引用这些 id）：
${evidenceText}

请输出更新后的完整状态（JSON 格式，不要额外文字）。

更新规则：
1. intent: 如果用户目标变化，更新 primary 或添加到 secondary
2. state: 更新当前状态；blockers 只引用 evidence id
3. changesMade: 追加新的改动，保留重要的旧改动（最多保留最近 10 条）
4. decisionsTaken: 追加新决策，保留所有旧决策
5. excludedApproaches: **必须保留所有已排除方案**，追加新的排除；每项必须引用 evidenceIds
6. nextSteps: 更新为当前的下一步，已完成的移除
7. 不要改写、概括或删除错误原文

输出纯 JSON：`;
  }

  /**
   * 生成初始 Anchor
   */
  async createAnchor(
    messages: ChatMessage[],
    startIndex: number,
    endIndex: number,
    llmConfig: LLMConfig,
    signal?: AbortSignal,
    evidence: EvidenceEntry[] = [],
  ): Promise<ConversationAnchor> {
    const conversationText = this.messagesToText(messages.slice(startIndex, endIndex));
    const prompt = this.buildInitialPrompt(conversationText, this.formatEvidenceForPrompt(evidence));

    const response = await callLLM(
      llmConfig,
      [
        { role: 'system', content: '你是对话状态提取器，只输出 JSON，不要其他内容。' },
        { role: 'user', content: prompt }
      ],
      [],
      signal
    );

    let anchorData: Partial<ConversationAnchor>;
    try {
      const content = response.content || '{}';
      // 尝试提取 JSON（可能包含 markdown 代码块）
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      anchorData = JSON.parse(jsonMatch ? jsonMatch[0] : content);
    } catch (error) {
      console.warn('Failed to parse anchor JSON, using empty anchor:', error);
      anchorData = {
        intent: { primary: '未知目标' },
        state: { summary: '', blockers: [] },
        changesMade: [],
        decisionsTaken: [],
        excludedApproaches: [],
        nextSteps: []
      };
    }

    const mergedEvidence = mergeEvidence([], evidence);

    return {
      schemaVersion: 2,
      intent: anchorData.intent || { primary: '未知目标' },
      state: this.normalizeState(anchorData.state),
      changesMade: anchorData.changesMade || [],
      decisionsTaken: anchorData.decisionsTaken || [],
      excludedApproaches: this.normalizeExcluded(anchorData.excludedApproaches),
      evidence: mergedEvidence,
      nextSteps: anchorData.nextSteps || [],
      metadata: {
        anchorVersion: 1,
        coverRange: { startIndex, endIndex },
        createdAt: Date.now(),
        tokensSaved: this.estimateTokensSaved(messages.slice(startIndex, endIndex), {
          ...(anchorData as ConversationAnchor),
          evidence: mergedEvidence,
        })
      }
    };
  }

  /**
   * 增量更新 Anchor
   */
  async updateAnchor(
    currentAnchor: ConversationAnchor,
    newMessages: ChatMessage[],
    newStartIndex: number,
    newEndIndex: number,
    llmConfig: LLMConfig,
    signal?: AbortSignal,
    evidence: EvidenceEntry[] = [],
  ): Promise<ConversationAnchor> {
    const newConversationText = this.messagesToText(newMessages);
    const prompt = this.buildUpdatePrompt(
      currentAnchor,
      newConversationText,
      this.formatEvidenceForPrompt(evidence),
    );

    const response = await callLLM(
      llmConfig,
      [
        { role: 'system', content: '你是对话状态更新器，只输出 JSON，不要其他内容。' },
        { role: 'user', content: prompt }
      ],
      [],
      signal
    );

    let updatedData: Partial<ConversationAnchor>;
    try {
      const content = response.content || '{}';
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      updatedData = JSON.parse(jsonMatch ? jsonMatch[0] : content);
    } catch (error) {
      console.warn('Failed to parse updated anchor JSON, keeping current:', error);
      updatedData = currentAnchor;
    }

    const mergedEvidence = mergeEvidence(currentAnchor.evidence ?? [], evidence);

    return {
      schemaVersion: 2,
      intent: updatedData.intent || currentAnchor.intent,
      state: this.normalizeState(updatedData.state ?? currentAnchor.state),
      changesMade: updatedData.changesMade || currentAnchor.changesMade,
      decisionsTaken: updatedData.decisionsTaken || currentAnchor.decisionsTaken,
      excludedApproaches: this.mergeExcludedApproaches(
        currentAnchor.excludedApproaches,
        this.normalizeExcluded(updatedData.excludedApproaches),
      ),
      evidence: mergedEvidence,
      nextSteps: updatedData.nextSteps || currentAnchor.nextSteps,
      metadata: {
        anchorVersion: currentAnchor.metadata.anchorVersion + 1,
        coverRange: {
          startIndex: currentAnchor.metadata.coverRange.startIndex,
          endIndex: newEndIndex
        },
        createdAt: Date.now(),
        tokensSaved: this.estimateTokensSaved(newMessages, {
          ...(updatedData as ConversationAnchor),
          evidence: mergedEvidence,
        })
      }
    };
  }

  /**
   * 第三层：结构压缩（不调 LLM，绝不丢证据）
   */
  compactAnchor(anchor: ConversationAnchor): ConversationAnchor {
    return {
      ...anchor,
      schemaVersion: 2,
      state: this.normalizeState(anchor.state),
      changesMade: anchor.changesMade.slice(-8),
      decisionsTaken: anchor.decisionsTaken.slice(-8),
      excludedApproaches: anchor.excludedApproaches,
      evidence: (anchor.evidence ?? [])
        .filter((entry) => entry.status !== 'resolved')
        .slice(0, 16),
      nextSteps: anchor.nextSteps.slice(0, 5),
      metadata: {
        ...anchor.metadata,
        anchorVersion: anchor.metadata.anchorVersion + 1,
        createdAt: Date.now(),
      },
    };
  }

  /**
   * 将 Anchor 转换为系统消息
   */
  anchorToSystemMessage(anchor: ConversationAnchor): ChatMessage {
    const sections: string[] = [];

    sections.push(`[对话状态 v${anchor.metadata.anchorVersion} · 工作记忆]`);
    sections.push('');

    // 1. 用户意图
    sections.push('📋 用户意图');
    sections.push(`主要目标: ${anchor.intent.primary}`);
    if (anchor.intent.secondary && anchor.intent.secondary.length > 0) {
      sections.push(`次要目标: ${anchor.intent.secondary.join(', ')}`);
    }
    sections.push('');

    // 2. 当前状态
    if (anchor.state?.summary) {
      sections.push('📌 当前状态');
      sections.push(anchor.state.summary);
      sections.push('');
    }
    if (anchor.state?.blockers && anchor.state.blockers.length > 0) {
      sections.push(`⛔ 当前阻塞: ${anchor.state.blockers.join('、')}`);
      sections.push('');
    }

    // 3. 已完成改动
    if (anchor.changesMade.length > 0) {
      sections.push('✅ 已完成改动');
      anchor.changesMade.forEach(c => {
        sections.push(`- [${c.type}] ${c.target}: ${c.summary}`);
      });
      sections.push('');
    }

    // 4. 已做决策
    if (anchor.decisionsTaken.length > 0) {
      sections.push('🎯 已做决策');
      anchor.decisionsTaken.forEach(d => {
        sections.push(`- ${d.decision}`);
        sections.push(`  原因: ${d.reason}`);
        if (d.context) {
          sections.push(`  背景: ${d.context}`);
        }
      });
      sections.push('');
    }

    // 5. 未解决的错误（原文）
    const evidenceText = renderEvidenceSection(anchor.evidence ?? []);
    if (evidenceText) {
      sections.push(evidenceText);
      sections.push('');
    }

    // 6. 已排除方案
    if (anchor.excludedApproaches.length > 0) {
      sections.push('❌ 已排除方案（不要再尝试）');
      anchor.excludedApproaches.forEach(e => {
        const refs = e.evidenceIds?.length ? `（证据: ${e.evidenceIds.join('、')}）` : '';
        sections.push(`- ${e.approach}${refs}`);
        sections.push(`  原因: ${e.reason}`);
        if (e.doNotRetryUnless) {
          sections.push(`  除非: ${e.doNotRetryUnless}`);
        }
      });
      sections.push('');
    }

    // 7. 下一步
    if (anchor.nextSteps.length > 0) {
      sections.push('⏭️ 下一步');
      anchor.nextSteps.forEach(s => {
        const blocked = s.blockedBy ? ` (等待: ${s.blockedBy})` : '';
        sections.push(`- [${s.priority}] ${s.action}${blocked}`);
      });
      sections.push('');
    }

    sections.push('[状态结束，以下是最近的对话]');

    return {
      role: 'system',
      content: sections.join('\n')
    };
  }

  /**
   * 从系统消息中提取 Anchor（仅兼容旧消息；新实现从持久化 state_json 读取）
   */
  extractAnchorFromMessage(message: ChatMessage): ConversationAnchor | null {
    if (message.role !== 'system' || !message.content) {
      return null;
    }

    const match = message.content.match(/\[对话状态 v(\d+)/);
    if (!match) {
      return null;
    }

    const version = parseInt(match[1], 10);

    return {
      schemaVersion: 2,
      intent: { primary: '已有状态' },
      state: { summary: '', blockers: [] },
      changesMade: [],
      decisionsTaken: [],
      excludedApproaches: [],
      evidence: [],
      nextSteps: [],
      metadata: {
        anchorVersion: version,
        coverRange: { startIndex: 0, endIndex: 0 },
        createdAt: Date.now(),
        tokensSaved: 0
      }
    };
  }
}
