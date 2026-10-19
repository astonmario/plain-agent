/**
 * 路径解析与忽略模式（工作区简化版）
 * plain-agent 默认用 process.cwd() 作为工作区根；Agent 可以注入 workspaceRoot / PathGuard。
 */

import { resolve, isAbsolute } from 'path';
import type { PathGuard } from './path-guard';

/** 检索/遍历默认忽略模式（减噪，与安全无关） */
export const DEFAULT_IGNORED_PATTERNS = [
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  '.DS_Store',
];

/** 工作区根路径（当前进程工作目录） */
export function workspaceRoot(): string {
  return process.cwd();
}

export interface ResolvePathOptions {
  /** 相对路径的基准目录，默认 process.cwd() */
  base?: string;
  /** 注入后按策略校验读写边界 */
  guard?: PathGuard;
  mode?: 'read' | 'write';
}

/**
 * 将工具参数里的路径解析为绝对路径。
 * - 相对路径相对 base（默认工作区根）解析；
 * - 绝对路径原样解析；
 * - 传入 guard 时按 read/write 策略校验，越界抛 PathViolationError。
 */
export function resolvePath(filePath: string, options: ResolvePathOptions = {}): string {
  const base = options.base ?? workspaceRoot();
  if (options.guard) {
    return options.mode === 'write'
      ? options.guard.resolveWrite(filePath, base)
      : options.guard.resolveRead(filePath, base);
  }
  return isAbsolute(filePath) ? resolve(filePath) : resolve(base, filePath);
}

/** 判断给定名称是否命中忽略模式 */
export function isIgnored(name: string, patterns: string[] = DEFAULT_IGNORED_PATTERNS): boolean {
  return patterns.some((p) => {
    if (p.startsWith('*')) return name.endsWith(p.slice(1));
    return name === p;
  });
}
