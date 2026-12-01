/**
 * 子进程执行内核：本地执行器与容器执行器共用
 *
 * 负责超时、进程树终止、输出解码与（可选的）资源采样，把 child_process
 * 的细节收在一处；执行器只决定「用什么命令、在哪个环境里跑」。
 */

import { spawn } from 'node:child_process';
import type {
  ExecResult,
  ResourceMonitor,
  ResourceMonitorFactory,
  SandboxLimits,
} from './types';
import { OSResourceMonitor } from './monitor';
import { killTree, detachedIfPosix } from '../tools/process-kill';
import { createStreamDecoder } from '../tools/text-decode';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
/** 资源采样间隔：太密会拖慢命令，太疏会漏掉瞬时峰值 */
const SAMPLE_INTERVAL_MS = 1_000;

export interface RunProcessOptions {
  binary: string;
  args: string[];
  cwd: string;
  /** 已按策略裁剪好的环境变量 */
  env: NodeJS.ProcessEnv;
  /** 解析好的超时（ms） */
  timeoutMs: number;
  signal?: AbortSignal;
  /** 声明了上限时才传入，用于软限制采样 */
  limits?: SandboxLimits;
  monitorFactory?: ResourceMonitorFactory;
}

/** 超时兜底与钳制：下限 1s，上限 10min */
export function clampTimeout(requested: number | undefined, fallbackMs: number): number {
  const fallback = Math.min(Math.max(fallbackMs, 1000), MAX_TIMEOUT_MS);
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return fallback;
  return Math.min(Math.max(Math.round(requested), 1000), MAX_TIMEOUT_MS);
}

/** 策略里的 cpuMs 作为默认超时；未配置时用 120s */
export function defaultTimeoutFor(limits?: SandboxLimits): number {
  return limits?.cpuMs ?? DEFAULT_TIMEOUT_MS;
}

export function runProcess(options: RunProcessOptions): Promise<ExecResult> {
  const startedAt = Date.now();
  const monitorFactory = options.monitorFactory ?? ((pid: number) => new OSResourceMonitor(pid));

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
      child = spawn(options.binary, options.args, {
        cwd: options.cwd,
        env: options.env,
        signal: options.signal,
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
    }, options.timeoutMs);

    // 资源软限制：仅在策略声明了内存/进程上限时才采样，默认零开销
    const limits = options.limits;
    if (child.pid && (limits?.memoryMb || limits?.processes)) {
      const monitor: ResourceMonitor = monitorFactory(child.pid);
      sampleTimer = setInterval(() => {
        if (settled || sampling) return;
        sampling = true;
        void monitor.sample()
          .then((sample) => {
            if (!sample || settled) return;
            if (limits?.memoryMb && sample.memoryMb > limits.memoryMb) {
              violation = `内存超限：${sample.memoryMb}MB > ${limits.memoryMb}MB`;
            } else if (limits?.processes && sample.processes > limits.processes) {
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
        violation,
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
