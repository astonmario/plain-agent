/**
 * 交互式验证配置归一化（默认值只在这里定义一次）
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import type { InteractiveVerificationConfig } from '../types';
import type { VerificationCheck } from '../tasks/verification';

export interface ResolvedVerificationConfig {
  enabled: boolean;
  checks?: VerificationCheck[];
  timeoutMs: number;
  totalTimeoutMs: number;
  autoFix: boolean;
  maxFixRounds: number;
  alwaysRun: boolean;
  includeTests: boolean;
}

export function resolveVerificationConfig(
  input?: InteractiveVerificationConfig,
): ResolvedVerificationConfig {
  return {
    enabled: input?.enabled ?? true,
    checks: input?.checks && input.checks.length > 0 ? input.checks : undefined,
    timeoutMs: input?.timeoutMs ?? 120_000,
    totalTimeoutMs: input?.totalTimeoutMs ?? 300_000,
    autoFix: input?.autoFix ?? true,
    maxFixRounds: Math.max(0, Math.min(input?.maxFixRounds ?? 1, 3)),
    alwaysRun: input?.alwaysRun ?? false,
    includeTests: input?.includeTests ?? false,
  };
}

/** 验证日志目录：~/.plain-agent/verify/<sessionId>/<taskId>/ */
export function verificationLogDir(sessionId: string, taskId: string): string {
  return join(homedir(), '.plain-agent', 'verify', sessionId, taskId);
}

/**
 * 只改了这些扩展名的文件时不必跑检查：文档改动让 typecheck 重跑一遍纯属浪费。
 * 注意 .json 不在内 —— package.json / tsconfig 改坏是会被抓到的真问题。
 */
const DOC_EXTENSIONS = ['.md', '.mdx', '.txt', '.rst', '.adoc'];

export function isDocsOnly(files: string[]): boolean {
  if (files.length === 0) return false;
  return files.every((file) => {
    const lower = file.toLowerCase();
    return DOC_EXTENSIONS.some((ext) => lower.endsWith(ext));
  });
}
