/**
 * 沙盒路径判定：执行器共用（本地 / 容器）
 */

import { isAbsolute, relative, resolve } from 'node:path';
import type { SandboxPolicy } from './types';
import { SandboxViolationError } from './types';

/** target 是否落在 roots 之内（Windows 下大小写不敏感） */
export function withinRoots(target: string, roots: string[]): boolean {
  const normalized = process.platform === 'win32' ? target.toLowerCase() : target;
  return roots.some((root) => {
    const base = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
    const rel = relative(base, normalized);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}

/** 解析并校验 cwd；越界抛 SandboxViolationError */
export function resolveSandboxCwd(policy: SandboxPolicy, requested?: string): string {
  const target = resolve(requested ?? policy.workspaceRoot);
  if (!withinRoots(target, policy.writeRoots)) {
    throw new SandboxViolationError(
      `命令工作目录越界：${target}`,
      `允许范围：${policy.writeRoots.join(', ')}`,
    );
  }
  return target;
}
