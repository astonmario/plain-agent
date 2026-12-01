/**
 * 沙盒策略预设：把 permissionMode 映射成明确的执行边界
 *
 * - trust：沿用宿主环境与全部网络，行为与改造前一致（开发默认）
 * - standard / ask：最小环境变量，命令 cwd 限定在工作区
 *
 * 网络默认可由 `PLAIN_AGENT_NETWORK=deny` 收紧，用于需要断网的回归/演示场景。
 */

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { SandboxPolicy } from './types';

export type SandboxPermissionMode = 'standard' | 'trust' | 'ask';

function resolveNetwork(): SandboxPolicy['network'] {
  const raw = process.env.PLAIN_AGENT_NETWORK?.trim().toLowerCase();
  return raw === 'deny' ? 'deny' : 'allow';
}

export function sandboxPolicyFor(
  mode: SandboxPermissionMode | undefined,
  workspaceRoot: string,
): SandboxPolicy {
  const root = resolve(workspaceRoot);
  const network = resolveNetwork();
  const readRoots = [root, homedir()];

  if (mode === 'trust') {
    return {
      workspaceRoot: root,
      readRoots,
      writeRoots: [root],
      network,
      env: 'inherit',
    };
  }

  return {
    workspaceRoot: root,
    readRoots,
    writeRoots: [root],
    network,
    env: 'minimal',
    limits: { cpuMs: 600_000 },
  };
}

/** 最小环境变量白名单：Windows 缺少 SystemRoot/ComSpec 时连 shell 都起不来 */
const MINIMAL_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMP',
  'TEMP',
  'TMPDIR',
  'SystemRoot',
  'SystemDrive',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'LANG',
  'LC_ALL',
  'SHELL',
  'TERM',
];

/** 按策略裁剪环境变量；extra 只允许覆盖白名单之外的非敏感项 */
export function buildSandboxEnv(
  policy: SandboxPolicy,
  extra?: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...(extra ?? {}) };
  if (policy.env === 'inherit') {
    return { ...process.env, ...merged };
  }
  for (const key of MINIMAL_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}
