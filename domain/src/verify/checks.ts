/**
 * 交互式验证：项目检查探测
 *
 * 和 tasks/ 下的验证不同：那里检查项由宿主为「持久化任务」显式声明，
 * 这里只做一件更轻的事 —— 从工作区里认出「这个项目该怎么验」，然后复用同一套
 * VerificationCheck / runVerificationCheck 执行。
 *
 * 探测顺序（都只依赖工作区里已有的东西，不装任何新依赖）：
 *   1. package.json 里的 typecheck / lint 脚本
 *   2. tsconfig.json + node_modules/.bin/tsc —— 项目没写脚本时的兜底
 *   3. eslint 配置 + node_modules/.bin/eslint
 *
 * test 默认不跑：它常常依赖数据库/端口，跑错一次就会把一次对话拖成几分钟。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { VerificationCheck } from '../tasks/verification';

export interface ProjectChecks {
  /** 检查命令执行的项目根目录 */
  root: string;
  checks: VerificationCheck[];
  /** 探测依据，便于排查「为什么没跑」 */
  sources: string[];
}

export interface DiscoverOptions {
  /** 是否把 package.json 的 test 脚本也算进来，默认 false */
  includeTests?: boolean;
  /** 向上找项目根的层数上限，默认 4 */
  maxDepth?: number;
}

const TYPE_SCRIPT_KEYS = ['typecheck', 'type-check', 'check:types', 'tsc'];
const LINT_SCRIPT_KEYS = ['lint', 'lint:check', 'check'];

let cache: { key: string; value: ProjectChecks } | null = null;

/** 测试用：清掉进程内探测缓存 */
export function clearProjectChecksCache(): void {
  cache = null;
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 从 cwd 向上找带 package.json / tsconfig.json 的目录 */
function findProjectRoot(start: string, maxDepth: number): string {
  let dir = resolve(start);
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    if (existsSync(join(dir, 'package.json')) || existsSync(join(dir, 'tsconfig.json'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(start);
}

/** node_modules/.bin 下的可执行文件是否存在（bash 会命中 .sh 垫片） */
function hasLocalBin(root: string, name: string): boolean {
  return existsSync(join(root, 'node_modules', '.bin', name));
}

function scriptCommand(script: string): VerificationCheck {
  return {
    kind: 'command',
    name: script,
    command: `npm run ${script} --silent`,
  };
}

/**
 * 探测当前工作区该怎么验证。
 * 结果按 root + package.json/tsconfig.json 的 mtime 缓存，改了配置会自动失效。
 */
export function discoverProjectChecks(
  cwd: string,
  options: DiscoverOptions = {},
): ProjectChecks {
  const root = findProjectRoot(cwd, options.maxDepth ?? 4);
  const pkgPath = join(root, 'package.json');
  const tsconfigPath = join(root, 'tsconfig.json');
  const key = `${root}|${mtimeOf(pkgPath)}|${mtimeOf(tsconfigPath)}|${options.includeTests ? 1 : 0}`;

  if (cache && cache.key === key) return cache.value;

  const checks: VerificationCheck[] = [];
  const sources: string[] = [];
  const used = new Set<string>();

  const pkg = existsSync(pkgPath) ? readJson(pkgPath) : null;
  const scripts =
    pkg && typeof pkg.scripts === 'object' && pkg.scripts !== null
      ? (pkg.scripts as Record<string, unknown>)
      : {};

  const hasScript = (name: string) => typeof scripts[name] === 'string';

  // 1. package.json 里的类型检查 / lint 脚本
  for (const name of TYPE_SCRIPT_KEYS) {
    if (!hasScript(name) || used.has('typecheck')) continue;
    used.add('typecheck');
    checks.push(scriptCommand(name));
    sources.push(`package.json#scripts.${name}`);
  }
  for (const name of LINT_SCRIPT_KEYS) {
    if (!hasScript(name) || used.has('lint')) continue;
    used.add('lint');
    checks.push(scriptCommand(name));
    sources.push(`package.json#scripts.${name}`);
  }
  if (options.includeTests) {
    for (const name of ['test', 'test:unit']) {
      if (!hasScript(name) || used.has('test')) continue;
      used.add('test');
      checks.push(scriptCommand(name));
      sources.push(`package.json#scripts.${name}`);
    }
  }

  // 2. 没有脚本但仓库里有 tsc：直接跑本地二进制，避免 npx 触网
  if (!used.has('typecheck') && existsSync(tsconfigPath) && hasLocalBin(root, 'tsc')) {
    used.add('typecheck');
    checks.push({
      kind: 'command',
      name: 'tsc --noEmit',
      command: 'node_modules/.bin/tsc --noEmit',
    });
    sources.push('tsconfig.json + node_modules/.bin/tsc');
  }

  // 3. eslint 兜底
  const hasEslintConfig = [
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.cjs',
    '.eslintrc',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.json',
  ].some((name) => existsSync(join(root, name)));
  if (!used.has('lint') && hasEslintConfig && hasLocalBin(root, 'eslint')) {
    used.add('lint');
    checks.push({
      kind: 'command',
      name: 'eslint',
      command: 'node_modules/.bin/eslint . --max-warnings=0',
    });
    sources.push('eslint 配置 + node_modules/.bin/eslint');
  }

  const value: ProjectChecks = { root, checks, sources };
  cache = { key, value };
  return value;
}
