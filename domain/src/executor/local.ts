/**
 * 本地进程执行器：保留当前行为，作为开发默认实现
 *
 * 与改造前的差别只有三处，且都来自 SandboxPolicy：
 * 1. 命令 cwd 默认是工作区，且必须落在 writeRoots 内（越界直接拒绝）；
 * 2. standard/ask 下只注入最小环境变量；
 * 3. 超时统一走 killTree，信号终止与退出码归一化为 ExecResult。
 *
 * 它不是强隔离（进程仍以用户权限运行），Windows Job Object / 容器执行器
 * 后续实现同一 Executor 接口替换本类。
 */

import { spawn } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';
import type {
  ExecRequest,
  ExecResult,
  Executor,
  ResourceMonitorFactory,
  SandboxPolicy,
} from './types';
import { SandboxViolationError } from './types';
import { buildSandboxEnv } from './policy';
import { OSResourceMonitor } from './monitor';
import { killTree, detachedIfPosix } from '../tools/process-kill';
import { createStreamDecoder } from '../tools/text-decode';
import { resolveShell } from '../tools/shell';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** 资源采样间隔：太密会拖慢命令，太疏会漏掉瞬时峰值 */
const SAMPLE_INTERVAL_MS = 1_000;

/** cwd 是否在允许的根内（大小写不敏感，避免 Windows 盘符差异） */
function withinRoots(target: string, roots: string[]): boolean {
  const normalized = process.platform === 'win32' ? target.toLowerCase() : target;
  return roots.some((root) => {
    const base = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
    const rel = relative(base, normalized);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}

export class LocalProcessExecutor implements Executor {
  readonly kind = 'local-process';

  constructor(
    readonly policy: SandboxPolicy,
    /** 资源采样器注入点：默认用操作系统查询，测试可替换成确定性替身 */
    private readonly monitorFactory: ResourceMonitorFactory = (pid) => new OSResourceMonitor(pid),
  ) {}

  /** 解析并校验 cwd；越界抛 SandboxViolationError */
  resolveCwd(requested?: string): string {
    const target = resolve(requested ?? this.policy.workspaceRoot);
    if (!withinRoots(target, this.policy.writeRoots)) {
      throw new SandboxViolationError(
        `命令工作目录越界：${target}`,
        `允许范围：${this.policy.writeRoots.join(', ')}`,
      );
    }
    return target;
  }

  run(request: ExecRequest): Promise<ExecResult> {
    const cwd = this.resolveCwd(request.cwd);
    const { binary } = resolveShell(cwd, request.gitBashPath);
    const timeoutMs = this.resolveTimeoutMs(request.timeoutMs);
    const startedAt = Date.now();

    return new Promise<ExecResult>((resolvePromise) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      // Windows 上被 kill 的进程 close 事件 signal 为 null，用标志位记录超时
      let timedOut = false;
      let violation: string | undefined;
      let timer: NodeJS.Timeout | undefined;
      let sampleTimer: NodeJS.Timeout | undefined;
      let sampling = false;

      const finish = (result: ExecResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (sampleTimer) clearInterval(sampleTimer);
        resolvePromise(result);
      };

      let child;
      try {
        child = spawn(binary, ['-c', request.command], {
          cwd,
          env: buildSandboxEnv(this.policy, request.env),
          signal: request.signal,
          windowsHide: true,
          ...detachedIfPosix,
        });
      } catch (error) {
        finish({
          stdout: '',
          stderr: (error as Error).message,
          exitCode: null,
          signal: null,
          timedOut: false,
          durationMs: Date.now() - startedAt,
        });
        return;
      }

      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);

      // 资源软限制：仅在策略声明了内存/进程上限时才采样，默认零开销
      const limits = this.policy.limits;
      if (child.pid && (limits?.memoryMb || limits?.processes)) {
        const monitor = this.monitorFactory(child.pid);
        sampleTimer = setInterval(() => {
          if (settled || sampling) return;
          sampling = true;
          void monitor.sample()
            .then((sample) => {
              if (!sample || settled) return;
              if (limits.memoryMb && sample.memoryMb > limits.memoryMb) {
                violation = `内存超限：${sample.memoryMb}MB > ${limits.memoryMb}MB`;
              } else if (limits.processes && sample.processes > limits.processes) {
                violation = `进程数超限：${sample.processes} > ${limits.processes}`;
              }
              if (violation) killTree(child);
            })
            .catch(() => { /* 采样失败不判定超限 */ })
            .finally(() => { sampling = false; });
        }, SAMPLE_INTERVAL_MS);
        (sampleTimer as { unref?: () => void }).unref?.();
      }

      const decOut = createStreamDecoder();
      const decErr = createStreamDecoder();
      child.stdout?.on('data', (chunk: Buffer) => { stdout += decOut.decode(chunk); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += decErr.decode(chunk); });

      child.on('error', (error: Error) => {
        finish({
          stdout,
          stderr: stderr || error.message,
          exitCode: null,
          signal: null,
          timedOut: false,
          durationMs: Date.now() - startedAt,
        });
      });

      child.on('close', (code: number | null, signal: string | null) => {
        finish({
          stdout,
          stderr,
          exitCode: code,
          signal,
          timedOut: timedOut || signal === 'SIGTERM',
          durationMs: Date.now() - startedAt,
          violation,
        });
      });
    });
  }

  private resolveTimeoutMs(requested?: number): number {
    const fallback = this.policy.limits?.cpuMs
      ? Math.min(this.policy.limits.cpuMs, MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;
    if (typeof requested !== 'number' || !Number.isFinite(requested)) return fallback;
    return Math.min(Math.max(Math.round(requested), 1000), MAX_TIMEOUT_MS);
  }
}
