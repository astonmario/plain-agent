/**
 * lookup_history / L1 截断提示 / 回捞豁免 的自测
 */

import { HistoryManager } from '../src/history-manager';
import { createHistoryLookupTool } from '../src/tools/history-lookup';
import type { ChatMessage, ToolContext } from '../src/types';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function makeCtx(exempt: string[] = []): ToolContext {
  return {
    signal: new AbortController().signal,
    sessionId: 'test-session',
    toolCallId: 'call_lookup',
    emitEvent: () => {},
    exemptToolResult: (callId) => exempt.push(callId),
  };
}

/** 一轮里两个工具调用：结果必须按 call_id 精确配对 */
function multiToolMessages(): ChatMessage[] {
  return [
    { role: 'user', content: '读文件并跑命令' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        { id: 'call_b', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_a', content: 'read-output-full' },
    { role: 'tool', tool_call_id: 'call_b', content: 'bash-output-full' },
  ];
}

async function testLookupByCallId() {
  const messages = multiToolMessages();
  const tool = createHistoryLookupTool(() => messages);
  const exempt: string[] = [];

  const output = await tool.handler({ call_id: 'call_b' }, makeCtx(exempt));

  assert(output.includes('bash-output-full'), 'lookup_history: 按 call_id 应返回 bash 的结果');
  assert(!output.includes('read-output-full'), 'lookup_history: 不应误配同轮第一个工具的结果');
  assert(exempt.includes('call_lookup'), 'lookup_history: 应豁免本次回捞结果的下一轮截断');
}

async function testLookupByToolName() {
  const messages = multiToolMessages();
  const tool = createHistoryLookupTool(() => messages);

  const output = await tool.handler({ tool_name: 'bash' }, makeCtx());

  assert(output.includes('bash-output-full'), 'lookup_history: 按 tool_name 应命中 bash 的结果');
  assert(!output.includes('read-output-full'), 'lookup_history: 按 tool_name 不应命中其它工具的结果');
}

async function testTruncationHint() {
  const messages: ChatMessage[] = [
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'x'.repeat(500) },
  ];

  const manager = new HistoryManager({ maxToolOutputLength: 50 });
  const compressed = manager.compressQuick(messages);
  const content = compressed[1].content ?? '';

  assert(content.includes('已截断'), 'L1: 超长内容应被截断');
  assert(content.includes('lookup_history'), 'L1: 截断提示应告诉模型用 lookup_history');
  assert(content.includes('call_id="call_1"'), 'L1: 截断提示应带 call_id');
}

async function testExemptionIsOneShot() {
  const messages: ChatMessage[] = [
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'y'.repeat(500) },
  ];

  const manager = new HistoryManager({ maxToolOutputLength: 50 });
  manager.exemptToolResult('call_1');

  const first = manager.compressQuick(messages);
  assert(first[1].content === 'y'.repeat(500), 'L1: 豁免的第一轮应保留全文');

  const second = manager.compressQuick(messages);
  assert((second[1].content ?? '').includes('已截断'), 'L1: 豁免只生效一次，第二轮应恢复截断');
}

async function main() {
  await testLookupByCallId();
  await testLookupByToolName();
  await testTruncationHint();
  await testExemptionIsOneShot();
  console.log('✅ lookup_history 测试通过');
}

main().catch((error) => {
  console.error('❌ lookup_history 测试失败:', error);
  process.exitCode = 1;
});
