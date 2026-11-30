/**
 * 写入后的两件收尾工作（post-edit）
 *
 * 1. 格式化：项目里有 prettier / biome / eslint 就地对刚写的文件跑一次，
 *    让落盘内容和项目风格一致。借鉴 opencode 的做法：write / edit 之后同步跑，
 *    跑完再返回结果。
 *
 * 2. 回读确认：借鉴 DSH 的 fs-observation-policy —— 不信任「写成功」的返回值，
 *    而是在格式化之后再读一遍磁盘，确认改动真的落地了。
 *
 * 两条都遵循同一个原则：**正常情况零噪声**。回读永远做，但只有发现异常才在工具
 * 结果里追加一行；格式化只有真的改了内容才说一句。这样 token 成本几乎为零，
 * 但静默失败（写空、被外部覆盖、格式化吞掉内容）会被当场抓住。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { runVerificationCheck } from '../tasks/verification-runner';
import { decodeFileText } from './text-decode';
import type { PostEditConfig } from '../types';

export type { PostEditConfig } from '../types';

// ============ 配置 ============

export interface ResolvedPostEditConfig {
  enabled: boolean;
  format: boolean;
  observe: boolean;
  timeoutMs: number;
  maxFormatBytes: number;
  maxObserveBytes: number;
}

export function resolvePostEditConfig(input?: PostEditConfig): ResolvedPostEditConfig {
  return {
    enabled: input?.enabled ?? true,
    format: input?.format ?? true,
    observe: input?.observe ?? true,
    timeoutMs: input?.timeoutMs ?? 20_000,
    maxFormatBytes: input?.maxFormatBytes ?? 1024 * 1024,
    maxObserveBytes: input?.maxObserveBytes ?? 2 * 1024 * 1024,
  };
}

// ============ 格式化器探测 ============

export interface FormatterPick {
  name: string;
  /** 执行目录（项目根） */
  root: string;
  /** 由相对路径生成命令 */
  command: (relativePath: string) => string;
}

/** 只对这些扩展名跑格式化，避免把二进制/超大文件喂进去 */
const FORMATTABLE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.jsonc', '.css', '.scss', '.less',
  '.html', '.vue', '.svelte', '.md', '.mdx',
  '.yml', '.yaml',
]);

const CONFIG_CACHE = new Map<string, { key: string; pick: FormatterPick | null }>();

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function findProjectRoot(startDir: string, maxDepth = 5): string {
  let dir = resolve(startDir);
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    if (existsSync(resolve(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(startDir);
}

function hasBin(root: string, name: string): boolean {
  return existsSync(resolve(root, 'node_modules', '.bin', name));
}

function firstExisting(root: string, names: string[]): string | null {
  for (const name of names) {
    if (existsSync(resolve(root, name))) return name;
  }
  return null;
}

/**
 * 探测这个文件该用哪个格式化器。
 * 优先级：biome > prettier > eslint --fix（eslint 最慢，且语义上不是格式化器）。
 */
export function detectFormatter(filePath: string, workspaceRoot: string): FormatterPick | null {
  const ext = extname(filePath).toLowerCase();
  if (!FORMATTABLE_EXTENSIONS.has(ext)) return null;

  const root = findProjectRoot(dirname(resolve(filePath)), 6) || resolve(workspaceRoot);
  const biomeConfig = firstExisting(root, ['biome.json', 'biome.jsonc']);
  const prettierConfig = firstExisting(root, [
    '.prettierrc',
    '.prettierrc.json',
    '.prettierrc.yml',
    '.prettierrc.yaml',
    '.prettierrc.js',
    '.prettierrc.cjs',
    'prettier.config.js',
    'prettier.config.mjs',
    'prettier.config.cjs',
  ]);
  const eslintConfig = firstExisting(root, [
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.cjs',
    '.eslintrc',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.json',
  ]);

  const key = [
    root,
    biomeConfig ?? '-', mtimeOf(resolve(root, biomeConfig ?? 'biome.json')),
    prettierConfig ?? '-', mtimeOf(resolve(root, prettierConfig ?? 'prettier.config.js')),
    eslintConfig ?? '-',
    hasBin(root, 'biome') ? 1 : 0,
    hasBin(root, 'prettier') ? 1 : 0,
    hasBin(root, 'eslint') ? 1 : 0,
  ].join('|');

  const cached = CONFIG_CACHE.get(root);
  if (cached && cached.key === key) return cached.pick;

  let pick: FormatterPick | null = null;
  if (biomeConfig && hasBin(root, 'biome')) {
    pick = {
      name: 'biome',
      root,
      command: (rel) => `"node_modules/.bin/biome" format --write "${rel}"`,
    };
  } else if (prettierConfig && hasBin(root, 'prettier')) {
    pick = {
      name: 'prettier',
      root,
      command: (rel) => `"node_modules/.bin/prettier" --write "${rel}"`,
    };
  } else if (eslintConfig && hasBin(root, 'eslint')) {
    pick = {
      name: 'eslint --fix',
      root,
      command: (rel) => `"node_modules/.bin/eslint" --fix "${rel}"`,
    };
  }

  CONFIG_CACHE.set(root, { key, pick });
  return pick;
}

/** 测试用：清掉格式化器探测缓存 */
export function clearFormatterCache(): void {
  CONFIG_CACHE.clear();
}

// ============ 执行 ============

export interface FormatterOutcome {
  ran: boolean;
  name?: string;
  changed: boolean;
  durationMs: number;
  error?: string;
}

const EMPTY_FORMAT: FormatterOutcome = { ran: false, changed: false, durationMs: 0 };

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return -1;
  }
}

/** 就地格式化一个文件。失败只返回 error，绝不抛。 */
export async function runFormatter(
  pick: FormatterPick,
  absolutePath: string,
  options: { signal: AbortSignal; timeoutMs: number },
): Promise<FormatterOutcome> {
  const startedAt = Date.now();
  const before = sizeOf(absolutePath);
  if (before < 0) return { ...EMPTY_FORMAT, error: 'file-missing' };
  if (before > 1024 * 1024 * 8) return { ...EMPTY_FORMAT, error: 'file-too-large' };

  const rel = relative(pick.root, absolutePath).replace(/\\/g, '/');
  try {
    const outcome = await runVerificationCheck(
      { kind: 'command', name: pick.name, command: pick.command(rel) },
      {
        cwd: pick.root,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      },
    );
    const after = sizeOf(absolutePath);
    return {
      ran: true,
      name: pick.name,
      changed: after !== before,
      durationMs: outcome.durationMs ?? Date.now() - startedAt,
      error: outcome.status === 'failed' ? outcome.error ?? 'formatter-failed' : undefined,
    };
  } catch (error) {
    return {
      ran: false,
      name: pick.name,
      changed: false,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ============ 回读确认 ============

export type WriteExpectation =
  | { kind: 'write'; content: string }
  | { kind: 'edit'; oldString: string; newString: string };

export interface Observation {
  checked: boolean;
  warnings: string[];
}

/** 去掉所有空白后比较：格式化可能重排换行/缩进，但 token 不会变 */
function squeeze(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * 写后回读。只看三件最容易出错的事：
 *   - 文件被写空了
 *   - 写进去的内容读不回来（被外部覆盖 / 编码吃掉 / 格式化吞掉）
 *   - 该被替换掉的旧内容还在（仅当新旧不重叠时判断）
 * 正常情况返回空 warnings，调用方不要输出任何东西。
 */
export function observeWrite(
  absolutePath: string,
  expect: WriteExpectation,
  options: { maxObserveBytes: number },
): Observation {
  const size = sizeOf(absolutePath);
  if (size < 0) return { checked: true, warnings: ['文件写入后不存在'] };
  if (size === 0) return { checked: true, warnings: ['文件写入后为空（0 字节）'] };
  if (size > options.maxObserveBytes) return { checked: false, warnings: [] };

  let content: string;
  try {
    content = decodeFileText(readFileSync(absolutePath)).text;
  } catch (error) {
    return {
      checked: true,
      warnings: [`回读失败：${error instanceof Error ? error.message : String(error)}`],
    };
  }

  const warnings: string[] = [];
  const squashed = squeeze(content);

  const marker = expect.kind === 'write' ? expect.content : expect.newString;
  // 空标记（比如把内容删空）没有可校验的语义
  if (squeeze(marker).length > 0 && !squashed.includes(squeeze(marker))) {
    warnings.push(
      expect.kind === 'write'
        ? '回读内容与写入内容不一致（可能被格式化器或外部进程改写）'
        : '回读找不到刚写入的新内容（可能被格式化器或外部进程改写）',
    );
  }

  if (expect.kind === 'edit' && expect.oldString.trim().length > 0) {
    // 新旧内容有重叠时，"旧内容还在"是合法的（例如把 a 改成 aa）
    const overlap = expect.newString.includes(expect.oldString)
      || expect.oldString.includes(expect.newString);
    if (!overlap && squashed.includes(squeeze(expect.oldString))) {
      warnings.push('回读发现被替换的旧内容仍在文件里');
    }
  }

  return { checked: true, warnings };
}

// ============ 渲染 ============

/** 把格式化和回读结果渲染成追加在工具结果后面的文本；没有可说的就返回空串。 */
export function renderPostEditFeedback(
  format: FormatterOutcome | null,
  observation: Observation | null,
): string {
  const lines: string[] = [];

  if (format?.ran && format.changed) {
    lines.push(`[格式化] ${format.name} 重排了该文件`);
  } else if (format?.error && format.ran) {
    lines.push(`[格式化] ${format.name} 失败：${format.error}（文件已写入，未格式化）`);
  }

  if (observation?.warnings.length) {
    for (const warning of observation.warnings) lines.push(`[回读警告] ${warning}`);
  }

  return lines.length === 0 ? '' : `\n${lines.join('\n')}`;
}

// ============ 编排入口 ============

export interface PostEditResult {
  text: string;
  format: FormatterOutcome | null;
  observation: Observation | null;
}

/**
 * write_file / edit_file 成功后调用。
 * 顺序很重要：先格式化，再回读 —— 回读校验的必须是最终落盘状态。
 */
export async function runPostEdit(
  absolutePath: string,
  expect: WriteExpectation,
  options: {
    workspaceRoot: string;
    signal: AbortSignal;
    config?: PostEditConfig;
  },
): Promise<PostEditResult> {
  const cfg = resolvePostEditConfig(options.config);
  if (!cfg.enabled) return { text: '', format: null, observation: null };

  let format: FormatterOutcome | null = null;
  let observation: Observation | null = null;

  try {
    if (cfg.format && sizeOf(absolutePath) <= cfg.maxFormatBytes) {
      const pick = detectFormatter(absolutePath, options.workspaceRoot);
      if (pick) {
        format = await runFormatter(pick, absolutePath, {
          signal: options.signal,
          timeoutMs: cfg.timeoutMs,
        });
      }
    }
  } catch {
    /* 格式化永远不能让写操作失败 */
  }

  if (cfg.observe) {
    try {
      observation = observeWrite(absolutePath, expect, {
        maxObserveBytes: cfg.maxObserveBytes,
      });
    } catch {
      /* 同理 */
    }
  }

  return { text: renderPostEditFeedback(format, observation), format, observation };
}
