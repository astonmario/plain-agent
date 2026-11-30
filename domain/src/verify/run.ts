/**
 * 交互式验证：执行 + 报告
 *
 * 直接复用 tasks/verification-runner 的 runVerificationCheck（命令 / files-exist /
 * git-diff 三种检查），但不引入 TaskStore、租约、claim 那一套 ——
 * 交互式对话没有"可恢复的长任务"语义，验证结果只需要变成一轮反馈。
 */

import { basename, relative } from 'node:path';
import type { VerificationCheck } from '../tasks/verification';
import { runVerificationCheck } from '../tasks/verification-runner';

export interface VerifyCheckReport {
  name: string;
  kind: VerificationCheck['kind'];
  status: 'passed' | 'failed' | 'skipped';
  exitCode?: number | null;
  durationMs: number;
  error?: string;
  /** 输出尾部（供报告与排查）；完整输出在 outputRef 指向的日志里 */
  outputTail?: string;
  outputRef?: string;
}

export interface VerifyReport {
  passed: boolean;
  checks: VerifyCheckReport[];
  /** 工作区相对路径 */
  changedFiles: string[];
  durationMs: number;
  /** 因为取消/超预算而没跑的检查数 */
  skipped: number;
}

export interface RunVerificationOptions {
  /** 检查命令的 cwd（项目根） */
  root: string;
  checks: VerificationCheck[];
  signal: AbortSignal;
  /** 本轮改过的文件，绝对路径或相对路径都行，会归一化成相对路径 */
  changedFiles?: string[];
  /** 单检查超时，默认 120s */
  timeoutMs?: number;
  /** 整轮验证预算，默认 300s */
  totalTimeoutMs?: number;
  /** 输出日志目录；不传则不落文件，只在内存保留尾部 */
  logRoot?: string;
}

const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 300_000;

function toRelative(root: string, files: string[]): string[] {
  return files.map((file) => {
    const rel = relative(root, file);
    return rel && !rel.startsWith('..') ? rel : file;
  });
}

function safeLogName(index: number, name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  return `${String(index).padStart(2, '0')}-${cleaned || 'check'}.log`;
}

/** 顺序执行检查：并发跑这些命令只会抢 CPU、打乱输出，且失败时更难定位。 */
export async function runVerification(
  options: RunVerificationOptions,
): Promise<VerifyReport> {
  const startedAt = Date.now();
  const totalBudget = Math.max(options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS, 1_000);
  const perCheck = Math.max(options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS, 1_000);
  const deadline = startedAt + totalBudget;
  const checks: VerifyCheckReport[] = [];
  let skipped = 0;

  for (const [index, check] of options.checks.entries()) {
    if (options.signal.aborted) {
      checks.push({
        name: check.name,
        kind: check.kind,
        status: 'skipped',
        durationMs: 0,
        error: 'aborted',
      });
      skipped += 1;
      continue;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 250) {
      checks.push({
        name: check.name,
        kind: check.kind,
        status: 'skipped',
        durationMs: 0,
        error: 'verification-timeout',
      });
      skipped += 1;
      continue;
    }

    const logPath = options.logRoot
      ? `${options.logRoot}/${safeLogName(index, check.name)}`
      : undefined;

    try {
      const outcome = await runVerificationCheck(check, {
        cwd: options.root,
        timeoutMs: Math.min(perCheck, remaining),
        signal: options.signal,
        logPath,
      });
      checks.push({
        name: check.name,
        kind: check.kind,
        status: outcome.status,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        error: outcome.error,
        outputTail: outcome.outputTail,
        outputRef: outcome.outputRef,
      });
    } catch (error) {
      // 检查器本身崩了不能把整轮对话打断
      checks.push({
        name: check.name,
        kind: check.kind,
        status: 'failed',
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? `runner-crashed: ${error.message}` : 'runner-crashed',
      });
    }
  }

  return {
    passed: checks.every((check) => check.status === 'passed'),
    checks,
    changedFiles: toRelative(options.root, options.changedFiles ?? []),
    durationMs: Date.now() - startedAt,
    skipped,
  };
}

/** 事件流里用的轻量摘要：不带输出尾部，避免把 ws/SSE 撑爆。 */
export function summarizeReport(report: VerifyReport): {
  name: string;
  status: VerifyCheckReport['status'];
  durationMs: number;
  error?: string;
}[] {
  return report.checks.map((check) => ({
    name: check.name,
    status: check.status,
    durationMs: check.durationMs,
    error: check.error,
  }));
}

const MAX_TAIL_LINES = 40;
const MAX_REPORT_CHARS = 6_000;

function tailLines(text: string, limit: number): string {
  const lines = text.trimEnd().split('\n');
  return lines.length <= limit ? lines.join('\n') : lines.slice(-limit).join('\n');
}

/** 拼成给模型的反馈文本。总长有上限，避免一次失败把上下文顶爆。 */
export function formatVerificationReport(report: VerifyReport): string {
  const failed = report.checks.filter((check) => check.status !== 'passed');
  const files = report.changedFiles.length > 0
    ? report.changedFiles.join('、')
    : '（未检测到文件改动）';

  const parts: string[] = [
    '自动验证未通过，请修复后重新说明结果。',
    '',
    `本轮改动：${files}`,
    '',
    '检查结果：',
  ];

  for (const check of report.checks) {
    if (check.status === 'passed') {
      parts.push(`- ${check.name}：通过（${check.durationMs}ms）`);
      continue;
    }
    const reason = check.error ? `，${check.error}` : '';
    const exit = check.exitCode !== undefined && check.exitCode !== null ? ` exit ${check.exitCode}` : '';
    parts.push(`- ${check.name}：${check.status === 'skipped' ? '跳过' : '失败'}${exit}${reason}`);
    if (check.outputTail) {
      parts.push('```');
      parts.push(tailLines(check.outputTail, MAX_TAIL_LINES));
      parts.push('```');
    }
    if (check.outputRef) {
      parts.push(`（完整输出：${basename(check.outputRef)}）`);
    }
  }

  parts.push('');
  parts.push('要求：只改必要的代码来让上述检查通过；不要为了绕过检查而修改校验配置或删除测试。');

  const text = parts.join('\n');
  return text.length <= MAX_REPORT_CHARS
    ? text
    : `${text.slice(0, MAX_REPORT_CHARS)}\n…（报告过长已截断，共 ${failed.length} 项未通过）`;
}
