/**
 * Agent 层集成测试：锚点持久化 + 消息同步 + 重启复用
 *
 * 用本地假 LLM 服务，不依赖真实 API。
 */

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PlainAgent } from '../src/agent';
import { MemoryStorage } from '../src/storage/memory';
import type { ChatMessage } from '../src/types';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function startFakeLLM() {
  let anchorCalls = 0;
  let chatCalls = 0;

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let payload: any = {};
      try { payload = JSON.parse(body); } catch { /* ignore */ }

      const systemText = payload.messages?.[0]?.content ?? '';
      const isAnchorCall = payload.stream === false
        && (systemText.includes('对话状态提取器') || systemText.includes('对话状态更新器'));

      if (isAnchorCall) {
        anchorCalls++;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                intent: { primary: '测试目标' },
                state: { summary: '进行中', blockers: [] },
                changesMade: [],
                decisionsTaken: [],
                excludedApproaches: [],
                nextSteps: [],
              }),
            },
          }],
        }));
        return;
      }

      chatCalls++;
      res.setHeader('content-type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '完成' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    get anchorCalls() { return anchorCalls; },
    get chatCalls() { return chatCalls; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function conversation(turns: number): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: 'user', content: `任务 ${i}：` + '描述'.repeat(8) });
    messages.push({ role: 'assistant', content: `处理 ${i}：` + '结果'.repeat(8) });
  }
  return messages;
}

async function testAgentRestart(fake: Awaited<ReturnType<typeof startFakeLLM>>) {
  const storage = new MemoryStorage();
  const sessionId = 'agent-restart-session';
  const history = conversation(20);
  await storage.createSession(sessionId, 'restart');
  for (const msg of history) {
    await storage.saveMessage(sessionId, msg);
  }

  const makeAgent = () => new PlainAgent({
    llm: {
      provider: 'test',
      apiKey: 'test',
      model: 'test',
      baseUrl: fake.baseUrl,
    },
    tools: [],
    storage,
    sessionId,
    historyManagement: {
      maxTokens: 4000,
      compressionThreshold: 1000,
      aggressiveThreshold: 3000,
      keepRecentMessages: 4,
      maxToolOutputLength: 200,
    },
  });

  const first = makeAgent();
  await first.loadHistory();
  const beforeFirst = fake.anchorCalls;
  await first.submit('第一轮');
  const afterFirst = fake.anchorCalls as number;
  assert(afterFirst === beforeFirst + 1, '首次启动应生成一次锚点');
  first.destroy();

  const second = makeAgent();
  await second.loadHistory();
  const beforeSecond = fake.anchorCalls;
  await second.submit('第二轮');
  const afterSecond = fake.anchorCalls as number;
  assert(afterSecond === beforeSecond, '重启后应复用锚点，不重新摘要');

  const anchor = await storage.getAnchor(sessionId);
  assert(anchor?.coverage.to === 36, '重启后覆盖游标应保持');
  second.destroy();
}

async function main() {
  const fake = await startFakeLLM();
  const storage = new MemoryStorage();
  const sessionId = 'agent-anchor-session';

  const agent = new PlainAgent({
    llm: {
      provider: 'test',
      apiKey: 'test',
      model: 'test',
      baseUrl: fake.baseUrl,
    },
    tools: [],
    storage,
    sessionId,
    historyManagement: {
      maxTokens: 1200,
      compressionThreshold: 250,
      aggressiveThreshold: 900,
      keepRecentMessages: 4,
      maxToolOutputLength: 200,
    },
  });

  const system: ChatMessage = { role: 'system', content: '你是测试助手' };
  const history = [system, ...conversation(20)];
  const baseLength = history.length;
  (agent as any).fullMessages = history;

  await agent.submit('继续');
  assert(fake.anchorCalls === 1, '首次提交应生成一次锚点');
  assert(fake.chatCalls === 1, '首次提交应调用一次主模型');

  const anchor = await storage.getAnchor(sessionId);
  assert(anchor, '锚点应持久化');
  assert(anchor.coverage.to === baseLength - 1 - 4, '覆盖游标应停在最近 4 条之前');
  assert(anchor.state.evidence !== undefined, '锚点应带 evidence 字段');

  const afterFirst = (agent as any).fullMessages as ChatMessage[];
  assert(afterFirst.length === baseLength + 2, '压缩后新消息不能丢');
  assert(afterFirst[afterFirst.length - 1].role === 'assistant', '最后一条应是新回答');

  const sessionRows = await storage.loadMessages(sessionId);
  assert(sessionRows.length === 2, '会话视图应保存本轮 user + assistant 两条');

  // 第二次提交：应复用持久化锚点，不重新摘要
  await agent.submit('再继续');
  const anchorCallsAfter = fake.anchorCalls as number;
  assert(anchorCallsAfter === 1, '重启/二次提交不应重新摘要');
  const chatCallsAfter = fake.chatCalls as number;
  assert(chatCallsAfter === 2, '第二次提交应再调用一次主模型');

  const afterSecond = (agent as any).fullMessages as ChatMessage[];
  assert(afterSecond.length === baseLength + 4, '第二次提交的新消息也不能丢');
  const anchorAfter = await storage.getAnchor(sessionId);
  assert(anchorAfter?.version === anchor.version, '未触发压缩时锚点版本不变');

  await testAgentRestart(fake);

  agent.destroy();
  await fake.close();
  console.log('✅ Agent 锚点集成测试通过');
}

main().catch((error) => {
  console.error('❌ Agent 锚点集成测试失败:', error);
  process.exit(1);
});
