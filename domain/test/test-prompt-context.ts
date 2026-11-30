/**
 * 系统提示词组合层测试
 *
 * 这里守的核心不变量是：**基础人设只被追加，从不被替换**。
 * 关掉环境段时，输出必须与引入本机制之前逐字节相同。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ENVIRONMENT_SECTION_TITLE,
  buildSystemPrompt,
  collectEnvironment,
  composeSystemPrompt,
  renderEnvironmentBlock,
  resolvePromptSections,
} from '../src/prompt-context';
import { DEFAULT_SYSTEM_PROMPT } from '../src/prompt';
import { PlainAgent } from '../src/agent';

let passed = 0;
const failures: string[] = [];

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message}`);
    console.log(`  ❌ ${name} — ${message}`);
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
}

const workspace = mkdtempSync(join(tmpdir(), 'pa-prompt-'));

function makeAgent(overrides: Record<string, unknown> = {}): PlainAgent {
  return new PlainAgent({
    llm: { provider: 'openai', apiKey: 'test', model: 'test' },
    tools: [],
    sessionId: 'prompt-test',
    workspaceRoot: workspace,
    ...overrides,
  });
}

/** 取 agent 内部实际使用的 system prompt（fullMessages[0]） */
function systemPromptOf(agent: PlainAgent): string {
  const first = agent.getMessages(true)[0];
  assert(first && first.role === 'system', 'fullMessages[0] 应为 system');
  return typeof first.content === 'string' ? first.content : '';
}

async function main(): Promise<void> {
  console.log('\n系统提示词组合层测试\n');

  // ---- 1. 组合本身 ----

  await check('没有段时，输出与基础人设逐字节相同', () => {
    const base = '你是一个通用 AI 助手。';
    assertEqual(buildSystemPrompt({ base, sections: [] }), base, 'output');
  });

  await check('空内容的段被跳过，不产生多余空行', () => {
    const base = 'base';
    assertEqual(
      buildSystemPrompt({
        base,
        sections: [
          { id: 'a', title: '空的', content: '   ' },
          { id: 'b', content: '' },
        ],
      }),
      base,
      'output',
    );
  });

  await check('带标题的段渲染成二级标题，顺序保持', () => {
    const out = buildSystemPrompt({
      base: 'base',
      sections: [
        { id: 'a', title: '第一段', content: 'A' },
        { id: 'b', content: 'B' },
      ],
    });
    assertEqual(out, 'base\n\n## 第一段\nA\n\nB', 'output');
  });

  // ---- 2. 环境段 ----

  await check('environment=false 时一个段都不加', () => {
    assertEqual(resolvePromptSections({ environment: false }, workspace).length, 0, '段数');
    assertEqual(
      composeSystemPrompt(DEFAULT_SYSTEM_PROMPT, { environment: false }, workspace),
      DEFAULT_SYSTEM_PROMPT,
      '逐字节相同',
    );
  });

  await check('默认注入环境段，id 与标题稳定', () => {
    const sections = resolvePromptSections(undefined, workspace);
    assertEqual(sections.length, 1, '段数');
    assertEqual(sections[0].id, 'environment', 'id');
    assertEqual(sections[0].title, ENVIRONMENT_SECTION_TITLE, 'title');
    assert(sections[0].content.includes(workspace), '应包含工作区路径');
    assert(sections[0].content.includes('当前日期'), '应包含日期');
    assert(sections[0].content.includes(process.version), '应包含 Node 版本');
  });

  await check('环境段是会话级常量，连续采集结果一致', () => {
    const a = collectEnvironment({ workspace });
    const b = collectEnvironment({ workspace });
    assertEqual(renderEnvironmentBlock(a), renderEnvironmentBlock(b), '两次渲染');
  });

  await check('环境段不含秒级时间戳（否则会打掉前缀缓存）', () => {
    const block = renderEnvironmentBlock(collectEnvironment({ workspace }));
    assert(!/\d{2}:\d{2}:\d{2}/.test(block), `不应出现时分秒: ${block}`);
    assert(!block.includes(process.hrtime.bigint().toString()), '不应出现随机量');
  });

  await check('自定义 sections 追加在环境段之后', () => {
    const sections = resolvePromptSections(
      { sections: [{ id: 'project', title: '项目约定', content: '用两空格缩进' }] },
      workspace,
    );
    assertEqual(sections.length, 2, '段数');
    assertEqual(sections[0].id, 'environment', '第一段是环境');
    assertEqual(sections[1].id, 'project', '第二段是自定义');
  });

  // ---- 3. Agent 接线 ----

  await check('agent 默认：基础人设是前缀，后面多出环境段', () => {
    const agent = makeAgent();
    const prompt = systemPromptOf(agent);
    assert(prompt !== DEFAULT_SYSTEM_PROMPT, '默认应追加环境段');
    assert(prompt.startsWith(DEFAULT_SYSTEM_PROMPT), '基础人设必须原样保留在开头');
    assert(prompt.includes(`## ${ENVIRONMENT_SECTION_TITLE}`), '应包含环境段标题');
    agent.destroy();
  });

  await check('agent + environment:false：与引入前逐字节相同', () => {
    const agent = makeAgent({ promptContext: { environment: false } });
    assertEqual(systemPromptOf(agent), DEFAULT_SYSTEM_PROMPT, 'system prompt');
    agent.destroy();
  });

  await check('自定义 systemPrompt 仍然是"替换"语义，不被改写', () => {
    const agent = makeAgent({
      systemPrompt: '你是一个只读的问答助手。',
      promptContext: { environment: false },
    });
    assertEqual(systemPromptOf(agent), '你是一个只读的问答助手。', 'system prompt');
    agent.destroy();
  });

  await check('默认人设没有被塞进编码专用指令', () => {
    assert(
      DEFAULT_SYSTEM_PROMPT.startsWith('你是一个通用 AI 助手'),
      '默认人设应保持中性：' + DEFAULT_SYSTEM_PROMPT.slice(0, 40),
    );
    // 人设区（开头）不该出现编码专用措辞；后半段讲子 agent 时提到「代码审查员」
    // 是既有内容，属于示例而非人设，不在此列。
    const persona = DEFAULT_SYSTEM_PROMPT.slice(0, 120);
    for (const word of ['编码助手', '编程助手', '软件工程师', '代码审查']) {
      assert(!persona.includes(word), `人设区不应包含「${word}」`);
    }
  });

  await check('自定义段会被追加，且不改动 base', () => {
    const agent = makeAgent({
      promptContext: {
        environment: false,
        sections: [{ id: 'ui', title: '界面约定', content: '回复末尾可给选项' }],
      },
    });
    assertEqual(
      systemPromptOf(agent),
      `${DEFAULT_SYSTEM_PROMPT}\n\n## 界面约定\n回复末尾可给选项`,
      'system prompt',
    );
    agent.destroy();
  });

  console.log(`\n通过 ${passed}，失败 ${failures.length}\n`);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.error('测试异常:', error);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
