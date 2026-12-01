/**
 * P3 回放测试
 *
 * 1. llm_calls 存储（memory + sqlite）：按发生顺序读回、按任务过滤
 * 2. loop 记录：请求 hash 可复算、响应与工具调用落库
 * 3. Runtime.replay：mock 模式两次轨迹一致，工具不重复执行
 * 4. 异常路径：请求 hash 不一致告警、记录不足报错
 *
 * 运行：pnpm --filter @plain-agent/domain exec tsx test/test-replay.ts
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import {
  MemoryStorage,
  PlainAgent,
  SQLiteStorage,
} from '../src';
import { agentLoop } from '../src/loop';
import { ReplayError, ReplaySession } from '../src/runtime/replay';
import { computeLLMRequestHash, snapshotMessages } from '../src/tasks/llm-calls';
import type { LLMCallRecord, TaskRecord, TaskStore } from '../src/tasks';
import type { AgentEvent, ChatMessage, LLMConfig, Tool, ToolCall, ToolContext } from '../src/types';

// ============ fetch stub（真实 LLM 不参与）============

interface ScriptedReply {
  text?: string;
  toolCalls?: ToolCall[];
}

let scripted: ScriptedReply[] = [];

function sseResponse(reply: ScriptedReply): Response {
  const delta = reply.toolCalls
    ? {
      tool_calls: reply.toolCalls.map((call, index) => ({
        index,
        id: call.id,
        type: 'function',
        function: { name: call.function.name, arguments: call.function.arguments },
      })),
    }
    : { content: reply.text ?? '' };
  const body = `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`;
  return new Response(new TextEncoder().encode(body), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

globalThis.fetch = (async () => {
  const next = scripted.shift();
  if (!next) throw new Error('no scripted response left');
  return sseResponse(next);
}) as typeof fetch;

// ============ helpers ============

const LLM: LLMConfig = {
  provider: 'openai',
  apiKey: 'sk-test',
  model: 'model-for-replay',
  baseUrl: 'https://llm.example.test/v1',
};

function makeTask(sessionId: string, prompt: string): TaskRecord {
  const id = randomUUID();
  const now = Date.now();
  return {
    id,
    rootId: id,
    sessionId,
    prompt,
    status: 'completed',
    attempt: 1,
    maxAttempts: 3,
    createdAt: now,
    updatedAt: now,
  };
}

function callLLMWithTool(id: string): ToolCall {
  return {
    id,
    type: 'function',
    function: { name: 'echo', arguments: JSON.stringify({ text: 'hi' }) },
  };
}

function makeCtx(
  store: TaskStore,
  taskId: string,
  sessionId: string,
  events: AgentEvent[] = [],
): ToolContext {
  return {
    signal: new AbortController().signal,
    sessionId,
    taskId,
    taskStore: store,
    emitEvent: (event) => events.push(event),
  };
}

function makeSampleCall(overrides: Partial<LLMCallRecord> = {}): LLMCallRecord {
  return {
    id: randomUUID(),
    sessionId: 'session-x',
    taskId: 'task-x',
    iteration: 1,
    model: LLM.model,
    requestHash: 'hash',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    response: { content: 'ok' },
    durationMs: 12,
    status: 'ok',
    createdAt: Date.now(),
    ...overrides,
  };
}

// ============ 1. 存储 ============

async function testStore(name: string, store: TaskStore): Promise<void> {
  const first = makeSampleCall({ taskId: `${name}-task`, createdAt: 1000 });
  const second = makeSampleCall({ taskId: `${name}-task`, createdAt: 2000, iteration: 2 });
  const other = makeSampleCall({ taskId: `${name}-other`, createdAt: 3000 });
  // 故意乱序写入：读取必须按 created_at 升序
  await store.saveLLMCall(second);
  await store.saveLLMCall(first);
  await store.saveLLMCall(other);

  const taskCalls = await store.listLLMCalls({ taskId: `${name}-task` });
  assert.equal(taskCalls.length, 2, `${name}: 按任务过滤`);
  assert.deepEqual(taskCalls.map(call => call.id), [first.id, second.id], `${name}: 按发生顺序返回`);
  assert.deepEqual(taskCalls[1].messages, second.messages, `${name}: 消息快照被还原`);
  assert.equal(taskCalls[1].iteration, 2);

  const limited = await store.listLLMCalls({ taskId: `${name}-task`, limit: 1 });
  assert.equal(limited.length, 1, `${name}: limit 生效`);

  const traceCalls = await store.listLLMCalls({ traceId: 'trace-none' });
  assert.equal(traceCalls.length, 0, `${name}: trace 过滤`);
}

async function testMemoryStore(): Promise<void> {
  const storage = new MemoryStorage();
  await testStore('memory', storage.getTaskStore());
}

async function testSQLiteStore(): Promise<void> {
  const dbPath = join(tmpdir(), `plain-agent-replay-${randomUUID()}.db`);
  const storage = new SQLiteStorage(dbPath);
  try {
    await storage.createSession('sqlite-session', 'SQLite');
    await testStore('sqlite', storage.getTaskStore());
  } finally {
    storage.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

// ============ 2. 请求 hash ============

function testHashStability(): void {
  const a: ChatMessage[] = [
    { role: 'assistant', content: null, tool_calls: [callLLMWithTool('call-1')] },
  ];
  const b: ChatMessage[] = [
    { role: 'assistant', content: null, tool_calls: [callLLMWithTool('call-1')] },
  ];
  assert.equal(
    computeLLMRequestHash(LLM.model, a, ['echo']),
    computeLLMRequestHash(LLM.model, b, ['echo']),
    '同一请求 hash 稳定',
  );
  assert.notEqual(
    computeLLMRequestHash(LLM.model, a, ['echo']),
    computeLLMRequestHash(LLM.model, a, ['echo', 'bash']),
    '工具集变化会改变 hash',
  );

  // 字段顺序不同的 tool 消息应被归一化成同一个 hash
  const toolA: ChatMessage[] = [{ role: 'tool', content: 'x', tool_call_id: 'c1' }];
  const toolB: ChatMessage[] = [{ role: 'tool', tool_call_id: 'c1', content: 'x' }];
  assert.equal(
    computeLLMRequestHash(LLM.model, toolA, []),
    computeLLMRequestHash(LLM.model, toolB, []),
    '消息字段顺序不影响 hash',
  );
  assert.equal(snapshotMessages(toolB)[0].tool_call_id, 'c1', 'snapshot 保留 tool_call_id');
}

// ============ 3. loop 记录 + Runtime.replay ============

async function testRecordAndReplay(): Promise<void> {
  const storage = new MemoryStorage();
  const store = storage.getTaskStore();
  const sessionId = 'replay-session';
  await storage.createSession(sessionId, 'Replay');
  const task = makeTask(sessionId, 'run echo');
  await store.createTask(task);

  let echoCalls = 0;
  const echoTool: Tool = {
    name: 'echo',
    description: 'echo back',
    schema: {
      type: 'function',
      function: {
        name: 'echo',
        description: 'echo back',
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
      },
    },
    handler: async (args: any) => {
      echoCalls += 1;
      return `echo:${args.text}`;
    },
  };

  // --- 原始执行：一次工具调用 + 一次最终回答 ---
  scripted = [
    { toolCalls: [callLLMWithTool('call-1')] },
    { text: 'final answer' },
  ];
  const originResult = await agentLoop(
    'run echo',
    [{ role: 'user', content: 'run echo' }],
    makeCtx(store, task.id, sessionId),
    [echoTool],
    LLM,
  );
  assert.equal(originResult.result, 'final answer');

  const records = await store.listLLMCalls({ taskId: task.id });
  assert.equal(records.length, 2, '两次 LLM 调用各自落一条记录');
  assert.equal(records[0].response.toolCalls?.[0].function.name, 'echo', '记录保存工具调用');
  assert.equal(records[1].promptTokens, undefined, '流式未回传 usage 时留空');
  assert.match(records[0].requestHash, /^[0-9a-f]{64}$/, 'request hash 是 sha256');

  const expectedSecondHash = computeLLMRequestHash(
    LLM.model,
    records[1].messages,
    records[1].tools,
  );
  assert.equal(records[1].requestHash, expectedSecondHash, 'hash 可由 messages + 工具名复算');

  // --- Runtime.replay：mock 模式，工具不重复执行 ---
  const agent = new PlainAgent({
    llm: LLM,
    tools: [echoTool],
    taskStore: store,
    sessionId,
    permissionMode: 'trust',
    promptContext: { environment: false },
    // 关掉历史管理：否则会自动追加历史追溯工具，工具集与原始执行不一致
    historyManagement: { enabled: false },
  });
  const before = echoCalls;
  const first = await agent.replay(task.id, { mode: 'mock' });
  const second = await agent.replay(task.id, { mode: 'mock' });

  assert.equal(first.mode, 'mock');
  assert.equal(first.matched, true, 'mock 回放无差异');
  assert.equal(first.diffs.length, 0, 'mock 回放无告警');
  assert.equal(first.steps.length, 2, '回放覆盖两次模型调用');
  assert.equal(first.result, 'final answer', '回放得到与记录相同的最终回答');
  assert.equal(first.stopReason, 'completed');
  assert.equal(first.toolCalls.length, 1, '回放重放了那次工具调用');
  assert.equal(first.toolCalls[0].mocked, true, 'mock 模式下工具调用被标记为 mock');
  assert.equal(echoCalls, before, 'mock 模式不执行真实工具');
  assert.deepEqual(
    first.toolCalls.map(step => step.tool),
    second.toolCalls.map(step => step.tool),
    '同一任务回放两次，工具调用序列一致',
  );
  assert.deepEqual(first.expectedToolCalls, second.expectedToolCalls);

  // --- re-execute 模式：工具真的再跑一次 ---
  const reExecuted = await agent.replay(task.id, { mode: 're-execute' });
  assert.equal(reExecuted.matched, true, 're-execute 回放序列与记录一致');
  assert.equal(echoCalls, before + 1, 're-execute 模式重新执行了工具');

  agent.destroy();
}

// ============ 4. 异常路径 ============

async function testReplayWarnings(): Promise<void> {
  // hash 不一致：告警但继续用记录响应
  const record = makeSampleCall({ response: { content: 'cached' } });
  const mismatch = new ReplaySession([{ ...record, requestHash: 'not-the-hash' }], 'mock');
  const chunks: string[] = [];
  for await (const chunk of mismatch.llmStream(LLM, [{ role: 'user', content: 'changed' }], [])) {
    if (chunk.text) chunks.push(chunk.text);
  }
  assert.equal(chunks.join(''), 'cached', 'hash 不一致仍返回记录响应');
  assert.equal(mismatch.diffs.length, 1, 'hash 不一致产生一条告警');
  assert.equal(mismatch.diffs[0].kind, 'request-mismatch');
  assert.equal(mismatch.steps[0].matched, false);

  // 记录不足：第二次调用直接报错，而不是悄悄请求真实模型
  const missing = new ReplaySession([record], 'mock');
  for await (const _chunk of missing.llmStream(LLM, [{ role: 'user', content: 'hi' }], [])) {
    // 消费完第一次记录
  }
  await assert.rejects(async () => {
    for await (const _chunk of missing.llmStream(LLM, [{ role: 'user', content: 'hi' }], [])) {
      // 不应该有输出
    }
  }, ReplayError);
  assert.ok(missing.diffs.some(diff => diff.kind === 'missing-record'), '记录不足产生 missing-record 告警');

  // mock 模式下没有记录结果时给占位串，绝不真执行
  assert.match(
    missing.toolResultFor('unknown-call') ?? '',
    /未记录的工具结果/,
    'mock 缺结果时返回占位串',
  );
  assert.equal(
    new ReplaySession([record], 're-execute').toolResultFor('unknown-call'),
    undefined,
    're-execute 模式没有 mock 结果',
  );
}

// ============ run ============

async function main(): Promise<void> {
  await testMemoryStore();
  await testSQLiteStore();
  testHashStability();
  await testRecordAndReplay();
  await testReplayWarnings();
  console.log('PASS test-replay');
}

main().catch((error) => {
  console.error('FAIL test-replay:', error);
  process.exit(1);
});
