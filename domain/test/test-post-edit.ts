/**
 * 写后收尾（post-edit）测试
 *
 * 覆盖：
 *   1. 格式化器探测：biome > prettier > eslint，非代码扩展名直接跳过
 *   2. 格式化执行：真的改了文件就报 changed
 *   3. 回读确认：正常无噪声，异常（写空/内容对不上）能报出来
 *   4. 工具层端到端：edit_file / write_file 的返回值里追加格式化与警告
 */

import { execSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearFormatterCache,
  detectFormatter,
  observeWrite,
  runFormatter,
  runPostEdit,
} from '../src/tools/post-edit';
import { editFileTool, writeFileTool } from '../src/tools/file';
import type { ToolContext } from '../src/types';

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
    throw new Error(`${label}: 期望 ${String(expected)}，实际 ${String(actual)}`);
  }
}

// ============ 夹具 ============

const root = mkdtempSync(join(tmpdir(), 'pa-post-edit-'));
const binDir = join(root, 'node_modules', '.bin');
mkdirSync(binDir, { recursive: true });

writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'post-edit-fixture' }));
writeFileSync(join(root, '.prettierrc'), '{ "semi": true }');
mkdirSync(join(root, 'src'), { recursive: true });

// 假格式化器：默认在文件末尾追加一行；FAKE_PRETTIER_MODE=truncate 时把文件清空
writeFileSync(
  join(root, 'fake-prettier.js'),
  [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "const target = args[args.length - 1];",
    "if (process.env.FAKE_PRETTIER_MODE === 'truncate') {",
    "  fs.writeFileSync(target, '');",
    "} else if (process.env.FAKE_PRETTIER_MODE === 'noop') {",
    '  // 什么都不做',
    '} else {',
    "  let text = fs.readFileSync(target, 'utf8');",
    "  if (!text.endsWith('\\n')) text += '\\n';",
    "  fs.appendFileSync(target, '// formatted\\n');",
    '}',
  ].join('\n'),
);

const shimPath = join(binDir, 'prettier');
writeFileSync(
  shimPath,
  `#!/bin/sh\nnode "${join(root, 'fake-prettier.js').replace(/\\/g, '/')}" "$@"\n`,
);
try {
  chmodSync(shimPath, 0o755);
  execSync('chmod +x node_modules/.bin/prettier', { cwd: root, shell: 'bash', stdio: 'ignore' });
} catch {
  /* Windows 上 chmod 可能无效，bash 会按 shebang 兜底执行 */
}

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    signal: new AbortController().signal,
    sessionId: 'post-edit-test',
    emitEvent: () => {},
    workspaceRoot: root,
    ...overrides,
  };
}

async function main(): Promise<void> {
  console.log('\n写后收尾（post-edit）测试\n');

  // ---- 1. 探测 ----

  await check('没有格式化器配置时不返回任何东西', () => {
    const bare = mkdtempSync(join(tmpdir(), 'pa-post-bare-'));
    try {
      clearFormatterCache();
      assertEqual(detectFormatter(join(bare, 'a.ts'), bare), null, 'pick');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  await check('prettier 配置 + 本地二进制 → 选中 prettier', () => {
    clearFormatterCache();
    const pick = detectFormatter(join(root, 'src', 'a.ts'), root);
    assert(pick, '应探测到 prettier');
    assertEqual(pick.name, 'prettier', 'name');
    assert(
      pick.command('src/a.ts').includes('--write "src/a.ts"'),
      `命令应带 --write，实际: ${pick.command('src/a.ts')}`,
    );
  });

  await check('biome 优先于 prettier', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-post-biome-'));
    try {
      writeFileSync(join(dir, 'package.json'), '{}');
      writeFileSync(join(dir, 'biome.json'), '{}');
      writeFileSync(join(dir, '.prettierrc'), '{}');
      mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', '.bin', 'biome'), '#!/bin/sh\nexit 0\n');
      writeFileSync(join(dir, 'node_modules', '.bin', 'prettier'), '#!/bin/sh\nexit 0\n');
      clearFormatterCache();
      const pick = detectFormatter(join(dir, 'a.ts'), dir);
      assert(pick, '应探测到格式化器');
      assertEqual(pick.name, 'biome', 'name');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await check('非代码扩展名不格式化', () => {
    clearFormatterCache();
    assertEqual(detectFormatter(join(root, 'img.png'), root), null, 'png');
  });

  // ---- 2. 执行 ----

  await check('格式化真的改了文件时 changed=true', async () => {
    const target = join(root, 'src', 'fmt.ts');
    writeFileSync(target, 'const a = 1\n');
    clearFormatterCache();
    const pick = detectFormatter(target, root);
    assert(pick, '应探测到 prettier');
    const outcome = await runFormatter(pick, target, {
      signal: new AbortController().signal,
      timeoutMs: 20_000,
    });
    assertEqual(outcome.ran, true, 'ran');
    assertEqual(outcome.changed, true, 'changed');
    assert(readFileSync(target, 'utf-8').includes('// formatted'), '文件应被追加标记');
  });

  // ---- 3. 回读 ----

  await check('回读正常：内容对得上就没有警告', () => {
    const target = join(root, 'src', 'ok.ts');
    writeFileSync(target, 'export const ok = 1;\n');
    const obs = observeWrite(
      target,
      { kind: 'write', content: 'export const ok = 1;\n' },
      { maxObserveBytes: 2 * 1024 * 1024 },
    );
    assertEqual(obs.checked, true, 'checked');
    assertEqual(obs.warnings.length, 0, 'warnings');
  });

  await check('回读异常：内容对不上要报警', () => {
    const target = join(root, 'src', 'mismatch.ts');
    writeFileSync(target, 'something else\n');
    const obs = observeWrite(
      target,
      { kind: 'write', content: 'export const expected = 1;\n' },
      { maxObserveBytes: 2 * 1024 * 1024 },
    );
    assertEqual(obs.warnings.length, 1, 'warnings 数量');
    assert(obs.warnings[0].includes('不一致'), `警告文案: ${obs.warnings[0]}`);
  });

  await check('回读异常：文件被写空要报警', () => {
    const target = join(root, 'src', 'empty.ts');
    writeFileSync(target, '');
    const obs = observeWrite(
      target,
      { kind: 'edit', oldString: 'a', newString: 'b' },
      { maxObserveBytes: 2 * 1024 * 1024 },
    );
    assert(obs.warnings.some((w) => w.includes('为空')), `警告文案: ${obs.warnings.join(',')}`);
  });

  // ---- 4. 工具层端到端 ----

  await check('edit_file：格式化后被追加 [格式化] 一行，且没有回读警告', async () => {
    const rel = 'src/edit-e2e.ts';
    writeFileSync(join(root, rel), 'export const value = 1\n');
    clearFormatterCache();
    const result = await editFileTool.handler(
      { filePath: rel, oldString: 'value = 1', newString: 'value = 2' },
      makeCtx(),
    );
    assert(result.startsWith('Successfully edited file.'), `结果开头不对: ${result.slice(0, 60)}`);
    assert(result.includes('[格式化] prettier'), `缺少格式化提示: ${result}`);
    assert(!result.includes('[回读警告]'), `不该有回读警告: ${result}`);
    const disk = readFileSync(join(root, rel), 'utf-8');
    assert(disk.includes('value = 2'), '磁盘上应有新内容');
    assert(disk.includes('// formatted'), '磁盘上应有格式化标记');
  });

  await check('write_file：同样走格式化与回读', async () => {
    const rel = 'src/write-e2e.ts';
    clearFormatterCache();
    const result = await writeFileTool.handler(
      { filePath: rel, content: 'export const written = true;\n' },
      makeCtx(),
    );
    assert(result.startsWith('Successfully wrote'), `结果开头不对: ${result.slice(0, 60)}`);
    assert(result.includes('[格式化] prettier'), `缺少格式化提示: ${result}`);
    assert(readFileSync(join(root, rel), 'utf-8').includes('// formatted'), '应已格式化');
  });

  await check('格式化器把文件清空时，工具结果里出现回读警告', async () => {
    const rel = 'src/broken.ts';
    writeFileSync(join(root, rel), 'export const broken = 1\n');
    clearFormatterCache();
    process.env.FAKE_PRETTIER_MODE = 'truncate';
    try {
      const result = await editFileTool.handler(
        { filePath: rel, oldString: 'broken = 1', newString: 'broken = 2' },
        makeCtx(),
      );
      assert(result.includes('[回读警告]'), `应出现回读警告: ${result}`);
    } finally {
      delete process.env.FAKE_PRETTIER_MODE;
    }
  });

  await check('关闭 postEdit 后不再格式化，也不回读', async () => {
    const rel = 'src/off.ts';
    writeFileSync(join(root, rel), 'export const off = 1\n');
    clearFormatterCache();
    const result = await editFileTool.handler(
      { filePath: rel, oldString: 'off = 1', newString: 'off = 2' },
      makeCtx({ postEdit: { enabled: false } }),
    );
    assert(!result.includes('[格式化]'), `不该格式化: ${result}`);
    assert(!readFileSync(join(root, rel), 'utf-8').includes('// formatted'), '文件不该被格式化');
  });

  await check('runPostEdit：格式化器无变化时不产生任何文本', async () => {
    const rel = 'src/noop.ts';
    const target = join(root, rel);
    writeFileSync(target, 'export const noop = 1\n');
    clearFormatterCache();
    process.env.FAKE_PRETTIER_MODE = 'noop';
    try {
      const result = await runPostEdit(target, { kind: 'write', content: 'export const noop = 1\n' }, {
        workspaceRoot: root,
        signal: new AbortController().signal,
      });
      assertEqual(result.text, '', 'text');
      assertEqual(result.format?.changed, false, 'changed');
    } finally {
      delete process.env.FAKE_PRETTIER_MODE;
    }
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
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
