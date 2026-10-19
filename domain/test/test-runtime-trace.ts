/**
 * Runtime 接口与事件 trace 元数据测试
 * 运行：pnpm --filter @plain-agent/domain exec tsx test/test-runtime-trace.ts
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PlainAgent, createRuntime, stampEvent } from '../src';
import type { AgentEvent, EventMetaState } from '../src';

// 1. stampEvent：补齐 traceId/seq/taskId，已有字段不覆盖
const state: EventMetaState = { traceId: 'trace-1', seq: 0 };
const first = stampEvent({ type: 'user', message: 'hi', timestamp: 1 }, state);
assert.equal(first.traceId, 'trace-1');
assert.equal(first.seq, 1);

const inherited = stampEvent(
  { type: 'stopped', timestamp: 2, traceId: 'child-trace' } as AgentEvent,
  state,
);
assert.equal(inherited.traceId, 'child-trace');
assert.equal(inherited.seq, 2);

const taskEvent = stampEvent({ type: 'thinking', content: 'x', timestamp: 3 }, state, 'task-1');
assert.equal(taskEvent.taskId, 'task-1');
assert.equal(taskEvent.seq, 3);

// 2. createRuntime 返回 PlainAgent，且满足 AgentRuntime 的形状
const agent = createRuntime({
  llm: { provider: 'openai', apiKey: 'test-key', model: 'test-model' },
  tools: [],
  traceId: 'trace-fixed',
});

assert.ok(agent instanceof PlainAgent);
assert.ok(agent instanceof EventEmitter);
assert.equal(agent.traceId, 'trace-fixed');
assert.equal(typeof agent.submit, 'function');
assert.equal(typeof agent.cancel, 'function');
assert.equal(typeof agent.on, 'function');
assert.equal(typeof agent.getMessages, 'function');
assert.equal(typeof agent.getRunningTasks, 'function');
assert.deepEqual(agent.getRunningTasks(), []);

// 3. 未指定 traceId 时自动生成，且不同 Runtime 不同
const another = createRuntime({
  llm: { provider: 'openai', apiKey: 'test-key', model: 'test-model' },
  tools: [],
});
assert.ok(another.traceId.length > 0);
assert.notEqual(another.traceId, agent.traceId);

agent.destroy();
another.destroy();
console.log('PASS test-runtime-trace');
