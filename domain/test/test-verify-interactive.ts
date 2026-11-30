/**
 * 交互式验证（写完就验）测试
 *
 * 覆盖三块：
 *   1. 项目检查探测：package.json 脚本优先，tsc/eslint 兜底
 *   2. 执行 + 报告：失败/通过、退出码、输出尾部、取消
 *   3. 改动记录：按会话隔离的 touched 文件表
 *
 * 不依赖 LLM，也不依赖网络：检查命令就是 node 脚本。
 */

import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  discoverProjectChecks,
  clearProjectChecksCache,
  runVerification,
  formatVerificationReport,
  resolveVerificationConfig,
  isDocsOnly,
} from '../src/verify';
import {
  markFileTouched,
  listTouchedFiles,
  resetTouchedFiles,
} from '../src/tools/file';
import { PlainAgent } from '../src/agent';

let passed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return (async () => {
    try {
      await fn();
      passed += 1;
      console.log(`  ✅ ${name}`);
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      console.log(`  ❌ ${name} — ${error instanceof Error ? error.message : String(error)}`);
    }
  })();
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: 期望 ${String(expected)}，实际 ${String(actual)}`);
  }
}

// ============ 夹具：一个「类型检查会失败」的小项目 ============

const root = mkdtempSync(join(tmpdir(), 'pa-verify-'));

writeFileSync(
  join(root, 'package.json'),
  JSON.stringify(
    {
      name: 'verify-fixture',
      private: true,
      scripts: {
        typecheck: 'node fail.js',
        lint: 'node ok.js',
        test: 'node ok.js',
      },
    },
    null,
    2,
  ),
);

writeFileSync(
  join(root, 'fail.js'),
  [
    "console.error(\"src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\");",
    'process.exit(3);',
  ].join('\n'),
);
writeFileSync(join(root, 'ok.js'), 'process.exit(0);\n');

async function main(): Promise<void> {
  console.log('\n交互式验证测试\n');

  // ---- 1. 探测 ----

  await check('从 package.json 探测出 typecheck / lint，默认不含 test', () => {
    clearProjectChecksCache();
    const found = discoverProjectChecks(root);
    const names = found.checks.map((item) => item.name);
    assertEqual(found.root, root, 'root');
    assert(names.includes('typecheck'), `缺少 typecheck，实际: ${names.join(',')}`);
    assert(names.includes('lint'), `缺少 lint，实际: ${names.join(',')}`);
    assert(!names.includes('test'), '默认不应包含 test 脚本');
    assert(
      found.sources.some((item) => item.includes('package.json')),
      'sources 应记录 package.json 依据',
    );
  });

  await check('includeTests=true 时才带上 test 脚本', () => {
    clearProjectChecksCache();
    const found = discoverProjectChecks(root, { includeTests: true });
    assert(found.checks.some((item) => item.name === 'test'), '应包含 test 脚本');
  });

  await check('没有 package.json 脚本时回退到 tsconfig + 本地 tsc', () => {
    const bare = mkdtempSync(join(tmpdir(), 'pa-verify-bare-'));
    try {
      writeFileSync(join(bare, 'tsconfig.json'), '{"compilerOptions":{}}');
      // 伪造本地 tsc 垫片，无需真的装 typescript
      mkdirSync(join(bare, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(join(bare, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 0\n');
      clearProjectChecksCache();
      const found = discoverProjectChecks(bare);
      assertEqual(found.checks.length, 1, '检查项数量');
      assertEqual(found.checks[0].name, 'tsc --noEmit', '检查名');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  await check('空目录探测结果为空，不抛异常', () => {
    const empty = mkdtempSync(join(tmpdir(), 'pa-verify-empty-'));
    try {
      clearProjectChecksCache();
      const found = discoverProjectChecks(empty);
      assertEqual(found.checks.length, 0, '检查项数量');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  // ---- 2. 执行 + 报告 ----

  await check('失败检查：状态、退出码、输出尾部都能拿到', async () => {
    clearProjectChecksCache();
    const found = discoverProjectChecks(root);
    const report = await runVerification({
      root: found.root,
      checks: found.checks.filter((item) => item.name === 'typecheck'),
      signal: new AbortController().signal,
    });
    assertEqual(report.passed, false, 'passed');
    assertEqual(report.checks.length, 1, '检查项数量');
    const first = report.checks[0];
    assertEqual(first.status, 'failed', 'status');
    assertEqual(first.exitCode, 3, 'exitCode');
    assert(
      (first.outputTail ?? '').includes('error TS2322'),
      `输出尾部应含编译错误，实际: ${first.outputTail ?? '(空)'}`,
    );
  });

  await check('通过检查：passed=true 且不产生 skipped', async () => {
    clearProjectChecksCache();
    const found = discoverProjectChecks(root);
    const report = await runVerification({
      root: found.root,
      checks: found.checks.filter((item) => item.name === 'lint'),
      signal: new AbortController().signal,
    });
    assertEqual(report.passed, true, 'passed');
    assertEqual(report.skipped, 0, 'skipped');
  });

  await check('混合结果：整体失败，逐项状态如实', async () => {
    clearProjectChecksCache();
    const found = discoverProjectChecks(root);
    const report = await runVerification({
      root: found.root,
      checks: found.checks.filter((item) => item.name === 'typecheck' || item.name === 'lint'),
      signal: new AbortController().signal,
    });
    assertEqual(report.passed, false, 'passed');
    const byName = new Map(report.checks.map((item) => [item.name, item]));
    assertEqual(byName.get('typecheck')?.status, 'failed', 'typecheck');
    assertEqual(byName.get('lint')?.status, 'passed', 'lint');
  });

  await check('已取消的 signal：检查全部跳过且不执行命令', async () => {
    const controller = new AbortController();
    controller.abort();
    clearProjectChecksCache();
    const found = discoverProjectChecks(root);
    const report = await runVerification({
      root: found.root,
      checks: found.checks,
      signal: controller.signal,
    });
    assertEqual(report.passed, false, 'passed');
    assert(
      report.checks.every((item) => item.status === 'skipped'),
      '取消后不应有检查真正执行',
    );
    assertEqual(report.skipped, report.checks.length, 'skipped 数量');
  });

  await check('报告文本包含失败项、退出码与修复要求', async () => {
    clearProjectChecksCache();
    const found = discoverProjectChecks(root);
    const report = await runVerification({
      root: found.root,
      checks: found.checks.filter((item) => item.name === 'typecheck'),
      signal: new AbortController().signal,
      changedFiles: [join(root, 'src', 'a.ts')],
    });
    const text = formatVerificationReport(report);
    assert(text.includes('自动验证未通过'), '缺少开头结论');
    assert(text.includes('typecheck'), '缺少检查名');
    assert(text.includes('error TS2322'), '缺少错误输出');
    assert(text.includes('src/a.ts') || text.includes('src\\a.ts'), '缺少改动文件');
    assert(text.includes('不要为了绕过检查'), '缺少反作弊要求');
  });

  // ---- 3. 配置与改动记录 ----

  await check('配置默认值：开启、自动修复 1 轮、上限被夹住', () => {
    const defaults = resolveVerificationConfig(undefined);
    assertEqual(defaults.enabled, true, 'enabled');
    assertEqual(defaults.autoFix, true, 'autoFix');
    assertEqual(defaults.maxFixRounds, 1, 'maxFixRounds');
    assertEqual(defaults.alwaysRun, false, 'alwaysRun');
    assertEqual(resolveVerificationConfig({ maxFixRounds: 99 }).maxFixRounds, 3, 'maxFixRounds 上限');
    assertEqual(resolveVerificationConfig({ maxFixRounds: -1 }).maxFixRounds, 0, 'maxFixRounds 下限');
  });

  await check('只有文档改动时跳过验证', () => {
    assertEqual(isDocsOnly(['/a/README.md', '/a/docs/x.mdx']), true, 'docs');
    assertEqual(isDocsOnly(['/a/README.md', '/a/src/x.ts']), false, '混入代码');
    assertEqual(isDocsOnly([]), false, '空列表');
  });

  await check('touched 文件表按会话隔离且可重置', () => {
    resetTouchedFiles('s1');
    resetTouchedFiles('s2');
    markFileTouched('s1', '/w/a.ts');
    markFileTouched('s1', '/w/b.ts');
    markFileTouched('s2', '/w/c.ts');
    assertEqual(listTouchedFiles('s1').length, 2, 's1 数量');
    assertEqual(listTouchedFiles('s2').length, 1, 's2 数量');
    resetTouchedFiles('s1');
    assertEqual(listTouchedFiles('s1').length, 0, 's1 重置后');
    assertEqual(listTouchedFiles('s2').length, 1, 's2 不受影响');
    resetTouchedFiles('s2');
  });

  // ---- 4. Agent 钩子（不经过 LLM，直接调私有验证入口）----

  await check('agent 钩子：有改动 → 跑检查并发出 verification 事件', async () => {
    const sessionId = 'verify-hook-1';
    resetTouchedFiles(sessionId);
    const agent = new PlainAgent({
      llm: { provider: 'openai', apiKey: 'test', model: 'test' },
      tools: [],
      sessionId,
      workspaceRoot: root,
      verification: { autoFix: false },
    });
    const events: Array<Record<string, unknown>> = [];
    agent.on('event', (event) => events.push(event as unknown as Record<string, unknown>));

    markFileTouched(sessionId, join(root, 'src', 'a.ts'));
    const report = await (agent as unknown as {
      runInteractiveVerification: (
        taskId: string,
        signal: AbortSignal,
      ) => Promise<{ passed: boolean; checks: unknown[] } | null>;
    }).runInteractiveVerification('task-1', new AbortController().signal);

    assert(report, '有改动时应返回验证报告');
    assertEqual(report.passed, false, 'report.passed');
    const event = events.find((item) => item.type === 'verification');
    assert(event, '未发出 verification 事件');
    assertEqual(event.passed, false, 'event.passed');
    assertEqual(event.round, 0, 'event.round');
    assert(
      Array.isArray(event.checks) && (event.checks as unknown[]).length > 0,
      '事件应带检查摘要',
    );
    agent.destroy();
    resetTouchedFiles(sessionId);
  });

  await check('agent 钩子：没有改动 → 跳过，不发事件', async () => {
    const sessionId = 'verify-hook-2';
    resetTouchedFiles(sessionId);
    const agent = new PlainAgent({
      llm: { provider: 'openai', apiKey: 'test', model: 'test' },
      tools: [],
      sessionId,
      workspaceRoot: root,
      verification: { autoFix: false },
    });
    const events: Array<Record<string, unknown>> = [];
    agent.on('event', (event) => events.push(event as unknown as Record<string, unknown>));

    const report = await (agent as unknown as {
      runInteractiveVerification: (
        taskId: string,
        signal: AbortSignal,
      ) => Promise<unknown>;
    }).runInteractiveVerification('task-2', new AbortController().signal);

    assertEqual(report, null, '无改动应返回 null');
    assertEqual(events.filter((item) => item.type === 'verification').length, 0, '不应发事件');
    agent.destroy();
    resetTouchedFiles(sessionId);
  });

  await check('agent 钩子：显式 checks 覆盖自动探测', async () => {
    const sessionId = 'verify-hook-3';
    resetTouchedFiles(sessionId);
    const agent = new PlainAgent({
      llm: { provider: 'openai', apiKey: 'test', model: 'test' },
      tools: [],
      sessionId,
      workspaceRoot: root,
      verification: {
        autoFix: false,
        checks: [{ kind: 'files-exist', name: 'files', paths: ['package.json'] }],
      },
    });
    markFileTouched(sessionId, join(root, 'src', 'a.ts'));
    const report = await (agent as unknown as {
      runInteractiveVerification: (
        taskId: string,
        signal: AbortSignal,
      ) => Promise<{ passed: boolean; checks: Array<{ name: string }> } | null>;
    }).runInteractiveVerification('task-3', new AbortController().signal);

    assert(report, '应返回报告');
    assertEqual(report.checks.length, 1, '只应跑显式指定的 1 项');
    assertEqual(report.checks[0].name, 'files', '检查名');
    assertEqual(report.passed, true, 'package.json 存在应通过');
    agent.destroy();
    resetTouchedFiles(sessionId);
  });

  // ---- 汇总 ----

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
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
