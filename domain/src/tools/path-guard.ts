/**
 * 路径守卫（P1 隔离的第一步）
 *
 * 目标：文件工具不再直接相信模型给的路径，而是先归一化、解析符号链接，
 * 再确认落在策略允许的根目录内。默认策略由 Agent 注入：
 *  - 写：仅 workspaceRoot
 *  - 读：workspaceRoot + 用户 home（技能/配置）
 */

import { existsSync, realpathSync } from 'fs';
import { basename, dirname, isAbsolute, resolve, sep } from 'path';

export interface PathPolicy {
  readRoots: string[];
  writeRoots: string[];
}

export class PathViolationError extends Error {
  constructor(
    message: string,
    readonly requestedPath: string,
  ) {
    super(message);
    this.name = 'PathViolationError';
  }
}

/** 解析“最近的已存在祖先”的真实路径，再把不存在的尾部拼回去（防符号链接逃逸） */
function realpathLoose(input: string): string {
  let current = resolve(input);
  const tail: string[] = [];
  // 最多上溯到根，避免异常路径导致死循环
  for (let i = 0; i < 64; i++) {
    if (existsSync(current)) {
      let real: string;
      try {
        real = realpathSync.native(current);
      } catch {
        real = current;
      }
      return tail.length > 0 ? resolve(real, ...tail) : real;
    }
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  return resolve(input);
}

function normalizeRoot(root: string): string {
  const absolute = resolve(root);
  return existsSync(absolute) ? realpathLoose(absolute) : absolute;
}

function isInside(child: string, root: string): boolean {
  if (process.platform === 'win32') {
    const c = child.toLowerCase();
    const r = root.toLowerCase();
    return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
  }
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

export class PathGuard {
  private readonly readRoots: string[];
  private readonly writeRoots: string[];

  constructor(policy: PathPolicy) {
    this.readRoots = policy.readRoots.map(normalizeRoot);
    this.writeRoots = policy.writeRoots.map(normalizeRoot);
  }

  /** 解析并校验读路径，返回规范化后的绝对路径 */
  resolveRead(input: string, base: string): string {
    return this.enforce(input, base, this.readRoots, 'read');
  }

  /** 解析并校验写路径，返回规范化后的绝对路径 */
  resolveWrite(input: string, base: string): string {
    return this.enforce(input, base, this.writeRoots, 'write');
  }

  private enforce(input: string, base: string, roots: string[], mode: 'read' | 'write'): string {
    if (!input || input.includes('\0')) {
      throw new PathViolationError(`非法路径: ${JSON.stringify(input)}`, input);
    }
    const absolute = isAbsolute(input) ? resolve(input) : resolve(base, input);
    const real = realpathLoose(absolute);
    if (!roots.some((root) => isInside(real, root))) {
      const action = mode === 'read' ? '读取' : '写入';
      throw new PathViolationError(
        `拒绝${action}工作区之外的路径: ${absolute}（允许范围: ${roots.join(', ')}）`,
        absolute,
      );
    }
    return real;
  }
}
