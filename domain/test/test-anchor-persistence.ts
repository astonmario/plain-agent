/**
 * 工作记忆锚点：增量压缩、持久化、证据保留
 */

import { HistoryManager, compressAggressively, compressToolOutputs } from '../src/history-manager';
import { AnchorManager } from '../src/anchor';
import type { AnchorSnapshot, ConversationAnchor } from '../src/anchor';
import {
  extractEvidenceFromMessages,
  mergeEvidence,
  type EvidenceEntry,
} from '../src/evidence';
import { MemoryStorage } from '../src/storage/memory';
import { SQLiteStorage } from '../src/storage/sqlite';
import type { ChatMessage, LLMConfig } from '../src/types';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const llm: LLMConfig = {
  provider: 'test',
  apiKey: 'test',
  model: 'test',
};

class FakeAnchorManager extends AnchorManager {
  calls = { create: 0, update: 0, compact: 0 };
  seenEvidence: EvidenceEntry[] = [];

  async createAnchor(
    messages: ChatMessage[],
    startIndex: number,
    endIndex: number,
    _llmConfig: LLMConfig,
    _signal?: AbortSignal,
    evidence: EvidenceEntry[] = [],
  ): Promise<ConversationAnchor> {
    this.calls.create++;
    this.seenEvidence.push(...evidence);
    return {
      schemaVersion: 2,
      intent: { primary: '测试目标' },
      state: { summary: '进行中', blockers: evidence.slice(0, 1).map((e) => e.id) },
      changesMade: [],
      decisionsTaken: [],
      excludedApproaches: [],
      evidence,
      nextSteps: [],
      metadata: {
        anchorVersion: 1,
        coverRange: { startIndex, endIndex },
        createdAt: Date.now(),
        tokensSaved: 0,
      },
    };
  }

  async updateAnchor(
    current: ConversationAnchor,
    _messages: ChatMessage[],
    _startIndex: number,
    endIndex: number,
    _llmConfig: LLMConfig,
    _signal?: AbortSignal,
    evidence: EvidenceEntry[] = [],
  ): Promise<ConversationAnchor> {
    this.calls.update++;
    this.seenEvidence.push(...evidence);
    return {
      ...current,
      evidence: mergeEvidence(current.evidence ?? [], evidence),
      metadata: {
        ...current.metadata,
        anchorVersion: current.metadata.anchorVersion + 1,
        coverRange: { startIndex: 0, endIndex },
      },
    };
  }

  compactAnchor(anchor: ConversationAnchor): ConversationAnchor {
    this.calls.compact++;
    return super.compactAnchor(anchor);
  }
}

const config = {
  maxTokens: 1200,
  compressionThreshold: 250,
  aggressiveThreshold: 900,
  keepRecentMessages: 4,
  maxToolOutputLength: 200,
};

function conversation(turns: number): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'system', content: '你是测试助手' }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: 'user', content: `任务 ${i}：` + '描述'.repeat(8) });
    messages.push({ role: 'assistant', content: `处理 ${i}：` + '结果'.repeat(8) });
  }
  return messages;
}

async function testIncrementalCoverage() {
  const fake = new FakeAnchorManager();
  const manager = new HistoryManager(config, fake);
  const messages = conversation(20);

  const first = await manager.prepareContext(messages, null, llm);
  assert(first.level === 2, '首次应生成锚点（level 2）');
  assert(fake.calls.create === 1, '首次应调用一次 createAnchor');
  assert(first.anchor?.coverage.to === messages.length - 1 - config.keepRecentMessages,
    '覆盖游标应停在 keepRecentMessages 之前');
  assert(first.send.filter((m) => m.role === 'system').length === 2,
    '发送上下文应包含 system prompt + 锚点');

  // 同一批消息再准备一次：不应再调 LLM
  const second = await manager.prepareContext(messages, first.anchor, llm);
  assert(second.level === 0, '已覆盖的历史不应重复压缩');
  assert(fake.calls.create === 1 && fake.calls.update === 0, '不应重复调用摘要');

  // 追加 36 条消息：tail 重新达到 20 轮，只摘要新增 delta
  const grown = [...messages, ...conversation(18).slice(1)];
  const third = await manager.prepareContext(grown, first.anchor, llm);
  const updateCalls = fake.calls.update as number;
  assert(updateCalls === 1, '新增消息应走 updateAnchor');
  assert((third.anchor?.coverage.to ?? 0) > (first.anchor?.coverage.to ?? 0),
    '覆盖游标应向前推进');
  assert(third.send.length <= 2 + config.keepRecentMessages,
    '发送上下文应只包含锚点 + 最近消息');
}

async function testTailStaysTruncated() {
  const fake = new FakeAnchorManager();
  const manager = new HistoryManager(config, fake);
  const messages = conversation(20);
  messages.push({
    role: 'assistant',
    content: null,
    tool_calls: [{
      id: 'call_big',
      type: 'function',
      function: { name: 'bash', arguments: '{"command":"cat big.log"}' },
    }],
  });
  messages.push({ role: 'tool', tool_call_id: 'call_big', content: 'x'.repeat(10_000) });

  const prepared = await manager.prepareContext(messages, null, llm);
  const toolMessage = prepared.send.find((m) => m.role === 'tool');
  assert(toolMessage, '发送上下文应包含未覆盖的 tail 工具结果');
  assert((toolMessage.content ?? '').length < 2_000,
    '生成锚点后 tail 仍应保持 L1 截断，不能把原始长输出带回来');
}

async function testPersistenceAndRestart() {
  const fake = new FakeAnchorManager();
  const storage = new MemoryStorage();
  const sessionId = 's-persist';
  await storage.createSession(sessionId, 'persist');

  const manager = new HistoryManager(config, fake);
  const messages = conversation(20);
  const first = await manager.prepareContext(messages, null, llm);
  assert(first.anchor, '应生成锚点');
  assert(await storage.saveAnchor(sessionId, first.anchor), '首次保存应成功');

  const loaded = await storage.getAnchor(sessionId);
  assert(loaded?.coverage.to === first.anchor?.coverage.to, '重启后覆盖游标应一致');

  // 新 manager + 从存储加载：不应再调 LLM
  const restartedFake = new FakeAnchorManager();
  const restarted = new HistoryManager(config, restartedFake);
  const after = await restarted.prepareContext(messages, loaded, llm);
  assert(after.level === 0, '重启后应直接复用锚点');
  assert(restartedFake.calls.create === 0 && restartedFake.calls.update === 0,
    '重启后不应重新摘要');

  // 版本冲突：旧版本不能覆盖新版本
  const saved = await storage.saveAnchor(sessionId, { ...first.anchor, version: first.anchor.version + 1 });
  assert(saved === true, '更高版本应保存成功');
  const stale = await storage.saveAnchor(sessionId, first.anchor);
  assert(stale === false, '旧版本保存应被拒绝');
}

async function testEvidencePreserved() {
  const longLog = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
  const errorTail = [
    longLog,
    'TypeError: Cannot read properties of undefined (reading "id")',
    '    at getUser (src/user/service.ts:42:17)',
    '    at main (src/index.ts:10:3)',
    '3 failed, 12 passed',
  ].join('\n');

  const messages: ChatMessage[] = [
    {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call_err',
        type: 'function',
        function: { name: 'bash', arguments: '{"command":"pnpm test"}' },
      }],
    },
    { role: 'tool', tool_call_id: 'call_err', content: errorTail },
  ];

  const evidence = extractEvidenceFromMessages(messages);
  assert(evidence.length === 1, '应从工具输出抽到一条证据');
  const entry = evidence[0];
  assert(entry.signature.includes('TypeError'), '签名应包含异常类型');
  assert(entry.frames?.some((f) => f.file === 'src/user/service.ts' && f.line === 42),
    '应保留文件与行号');
  assert(entry.excerpt?.tail.includes('TypeError'), '长日志应保留尾部错误');
  assert(entry.rawRef?.type === 'call_id' && entry.rawRef.value === 'call_err',
    '应保留原始输出 handle');
  assert(entry.numbers?.some((n) => n.label === 'failed' && n.value === '3'),
    '应保留失败数量');

  // 同一错误重复出现：只留一条，occurrences 累加
  const merged = mergeEvidence(evidence, evidence);
  assert(merged.length === 1 && merged[0].occurrences === 2,
    '重复错误应合并为一个证据并计数');

  // L1 截断必须保留证据，而不是只留开头
  const compressed = compressToolOutputs(messages, { maxToolOutputLength: 100 });
  const content = compressed[1].content ?? '';
  assert(content.includes('[证据保留]'), 'L1 应使用证据信封');
  assert(content.includes('TypeError'), 'L1 后错误签名仍应存在');
  assert(content.includes('src/user/service.ts:42'), 'L1 后行号仍应存在');
  assert(content.includes('call_id="call_err"'), 'L1 后应保留原始输出 handle');

  // 锚点渲染必须包含错误证据
  const anchor: ConversationAnchor = {
    schemaVersion: 2,
    intent: { primary: '修测试' },
    state: { summary: '测试失败', blockers: [entry.id] },
    changesMade: [],
    decisionsTaken: [],
    excludedApproaches: [{
      approach: '直接改断言',
      reason: '不解决根因',
      evidenceIds: [entry.id],
    }],
    evidence,
    nextSteps: [],
    metadata: {
      anchorVersion: 1,
      coverRange: { startIndex: 0, endIndex: 1 },
      createdAt: Date.now(),
      tokensSaved: 0,
    },
  };

  const fake = new FakeAnchorManager();
  const manager = new HistoryManager(config, fake);
  const rendered = (manager as any).anchorManager.anchorToSystemMessage(anchor).content ?? '';
  assert(rendered.includes('未解决的错误'), '锚点应渲染未解决错误区');
  assert(rendered.includes('TypeError'), '锚点应保留错误原文');
  assert(rendered.includes('src/user/service.ts:42'), '锚点应保留文件行号');
  assert(rendered.includes('证据: ' + entry.id), '排除方案应引用证据 id');
}

async function testPrepareContextCollectsEvidence() {
  const fake = new FakeAnchorManager();
  const manager = new HistoryManager(config, fake);
  const messages = conversation(20);

  const errorMessages: ChatMessage[] = [
    {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call_boom',
        type: 'function',
        function: { name: 'bash', arguments: '{"command":"pnpm build"}' },
      }],
    },
    {
      role: 'tool',
      tool_call_id: 'call_boom',
      content: 'Error: build failed\n    at build (src/build.ts:15:2)',
    },
  ];
  const withError = [...messages, ...errorMessages, ...conversation(6).slice(1)];

  const prepared = await manager.prepareContext(withError, null, llm);
  assert(prepared.anchor, '应生成锚点');
  assert((prepared.anchor.state.evidence ?? []).length >= 1, '锚点应包含错误证据');
  const rendered = (manager as any).anchorManager.anchorToSystemMessage(prepared.anchor.state).content ?? '';
  assert(rendered.includes('build failed'), '锚点渲染应保留错误信息');
}

async function testAggressiveKeepsSystem() {
  const messages: ChatMessage[] = [
    { role: 'system', content: '系统提示' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
  ];
  const out = await compressAggressively(messages, llm, { keepRecentMessages: 10 });
  assert(out.some((m) => m.role === 'system' && m.content === '系统提示'),
    'L3 无锚点时应保留 system prompt');
  assert(out.some((m) => m.role !== 'system'), 'L3 应保留最近消息');
}

async function testSqlitePersistence() {
  const dbPath = join(tmpdir(), `plain-agent-anchor-${randomUUID()}.db`);
  const storage = new SQLiteStorage(dbPath);
  try {
    const sessionId = 'sqlite-anchor';
    await storage.createSession(sessionId, 'anchor');
    const state: ConversationAnchor = {
      schemaVersion: 2,
      intent: { primary: 'sqlite' },
      state: { summary: 'ok' },
      changesMade: [],
      decisionsTaken: [],
      excludedApproaches: [],
      evidence: [],
      nextSteps: [],
      metadata: {
        anchorVersion: 1,
        coverRange: { startIndex: 0, endIndex: 3 },
        createdAt: Date.now(),
        tokensSaved: 0,
      },
    };
    const anchor: AnchorSnapshot = {
      version: 1,
      coverage: { from: 0, to: 3, lastHash: 'abc' },
      state,
      tokensBefore: 100,
      tokensAfter: 20,
      updatedAt: Date.now(),
    };

    assert(await storage.saveAnchor(sessionId, anchor), 'SQLite 首次保存应成功');
    const loaded = await storage.getAnchor(sessionId);
    assert(loaded?.coverage.to === 3 && loaded.coverage.lastHash === 'abc', 'SQLite 应读回覆盖区间');
    assert(loaded?.state.intent.primary === 'sqlite', 'SQLite 应读回 state');

    assert(await storage.saveAnchor(sessionId, { ...anchor, version: 2 }), 'SQLite 高版本应保存');
    assert(!(await storage.saveAnchor(sessionId, anchor)), 'SQLite 拒绝旧版本');

    assert(await storage.saveAnchor(sessionId, { ...anchor, version: 3 }, 'task-1'), '任务锚点应独立保存');
    assert((await storage.getAnchor(sessionId, 'task-1'))?.version === 3, '任务锚点应可读回');
    await storage.deleteAnchor(sessionId, 'task-1');
    assert((await storage.getAnchor(sessionId, 'task-1')) === null, '任务锚点应可删除');
  } finally {
    storage.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

async function main() {
  await testIncrementalCoverage();
  await testTailStaysTruncated();
  await testPersistenceAndRestart();
  await testSqlitePersistence();
  await testEvidencePreserved();
  await testPrepareContextCollectsEvidence();
  await testAggressiveKeepsSystem();
  console.log('✅ 工作记忆锚点测试通过');
}

main().catch((error) => {
  console.error('❌ 工作记忆锚点测试失败:', error);
  process.exitCode = 1;
});
