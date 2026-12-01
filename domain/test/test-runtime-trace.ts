/**
 * Runtime 接口与事件 trace 元数据测试
 * 运行：pnpm --filter @plain-agent/domain exec tsx test/test-runtime-trace.ts
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  PlainAgent,
  Tracer,
  createRuntime,
  formatTraceparent,
  newSpanId,
  newTraceId,
  parseTraceparent,
  stampEvent,
} from '../src';
import type { AgentEvent, EventMetaState, SpanRecord } from '../src';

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

// 4. traceparent：解析合法头、拒绝非法头、生成可往返
assert.deepEqual(
  parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'),
  { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', parentSpanId: '00f067aa0ba902b7' },
);
assert.equal(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null);
assert.equal(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7'), null);
assert.equal(parseTraceparent(undefined), null);

const generatedTrace = newTraceId();
const generatedSpan = newSpanId();
assert.match(generatedTrace, /^[0-9a-f]{32}$/);
assert.match(generatedSpan, /^[0-9a-f]{16}$/);
assert.deepEqual(
  parseTraceparent(formatTraceparent(generatedTrace, generatedSpan)),
  { traceId: generatedTrace, parentSpanId: generatedSpan },
);

// 5. Tracer：父子关系、结局、落库出口、重复 end 幂等
const saved: SpanRecord[] = [];
const tracer = new Tracer({
  traceId: 'trace-spans',
  taskId: 'task-1',
  sessionId: 'session-1',
  sink: { saveSpan: (span) => { saved.push(span); } },
});
const parent = tracer.startSpan('agent.turn');
const child = tracer.startSpan('tool.call', { tool: 'bash' }, parent.id);
child.end({ status: 'error', attrs: { outcome: 'denied' } });
parent.end();
child.end(); // 重复结束不应产生第二条记录

assert.equal(tracer.spans.length, 2);
assert.equal(tracer.spans[0].parentSpanId, parent.id);
assert.equal(tracer.spans[0].status, 'error');
assert.equal(tracer.spans[0].attrs?.tool, 'bash');
assert.equal(tracer.spans[0].attrs?.outcome, 'denied');
assert.equal(tracer.spans[0].taskId, 'task-1');
assert.equal(tracer.spans[1].status, 'ok');
assert.equal(saved.length, 2, 'span sink 收到结束的 span');
assert.equal(saved[0].traceId, 'trace-spans');

console.log('PASS test-runtime-trace');
