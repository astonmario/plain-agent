/**
 * bash 后台任务注册表（搬运自 any-code domain/src/jobs.ts）
 * launch 立即返回 job id，输出后台累积；job_output 查询、job_kill 终止。
 *
 * P3-B：可选传入 track 上下文时，进程生命周期会先落库再 spawn，
 * 保证 worker 重启后仍能判断「还在跑 / 已完成 / 状态未知」。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, createWriteStream, type WriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { killTree, detachedIfPosix } from './process-kill';
import { createStreamDecoder } from './text-decode';

export const DONE_RETENTION_MS = 60_000;
export const DONE_JOB_LIMIT = 50;

export interface BashJob {
  id: string;
  command: string;
  intent?: string;
  output: string;
  truncated: boolean;
  done: boolean;
  exitCode: number | null;
  startedAt: number;
  finishedAt?: number;
  pid: number | undefined;
  /** P3-B：持久化进程记录 id（没有持久任务时为 undefined） */
  processId?: string;
  /** P3-B：是否被显式 kill，用于区分「取消」和「失败」 */
  cancelled?: boolean;
}

export interface JobProcessTracker {
  intent(input: {
    taskId: string;
    callId: string;
    command: string;
    cwd: string;
    logPath?: string;
  }): Promise<{ id: string } | null>;
  running(processId: string, pid: number | undefined, logPath?: string): Promise<void>;
  settleFromExit(
    processId: string,
    input: { exitCode: number | null; output: string; error?: string; cancelled?: boolean },
  ): Promise<boolean>;
}

export interface ProcessTrackContext {
  taskId: string;
  callId: string;
  tracker: JobProcessTracker;
}

const OUTPUT_CAP = 200_000;

interface InternalJob extends BashJob {
  child: ChildProcess;
  logStream?: WriteStream;
  tracker?: JobProcessTracker;
  trackedPromise?: Promise<void>;
}

export class JobRegistry {
  private jobs = new Map<string, InternalJob>();
  private listeners = new Set<(job: BashJob) => void>();
  private settleListeners = new Set<(job: BashJob) => void>();
  private killOnExit = true;

  /** 设置应用退出时是否终止后台任务（默认 true）。false = detached 任务可继续运行 */
  setKillOnExit(enable: boolean): void {
    this.killOnExit = enable;
  }

  /** 订阅任务完成事件；返回退订函数 */
  onDone(listener: (job: BashJob) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 订阅「终态已落库」的完成事件。
   * onDone 在进程退出时立刻触发；onSettled 在该次退出的持久化记录写完之后触发，
   * 编排器用它安全地唤醒任务（此时 listProcesses 已经能看到终态）。
   */
  onSettled(listener: (job: BashJob) => void): () => void {
    this.settleListeners.add(listener);
    return () => this.settleListeners.delete(listener);
  }

  /** 后台启动命令；返回 job id。
   * @param sessionId 会话 ID，用于构建日志路径（可选，不传则不写文件）
   * @param track 持久化上下文（可选）；传入时先落库再 spawn
   */
  async launch(
    binary: string,
    args: string[],
    cwd: string,
    intent?: string,
    sessionId?: string,
    track?: ProcessTrackContext,
  ): Promise<string> {
    const id = randomBytes(4).toString('hex');
    const command = args[args.length - 1] ?? '';

    // 可选：创建日志文件流（~/.plain-agent/sessions/<sessionId>/jobs/<id>.log）
    let logStream: WriteStream | undefined;
    let logPath: string | undefined;
    if (sessionId) {
      try {
        const logDir = join(homedir(), '.plain-agent', 'sessions', sessionId, 'jobs');
        mkdirSync(logDir, { recursive: true });
        logPath = join(logDir, `${id}.log`);
        logStream = createWriteStream(logPath, { flags: 'w' });
      } catch (err) {
        console.error(`[JobRegistry] 创建日志文件失败:`, err);
      }
    }

    // 先落库，再 spawn：崩溃后至少能查到「有过这次启动意图」。
    let processId: string | undefined;
    if (track) {
      try {
        const record = await track.tracker.intent({
          taskId: track.taskId,
          callId: track.callId,
          command,
          cwd,
          logPath,
        });
        processId = record?.id;
      } catch (err) {
        // 记不住也不能阻止用户的后台命令；这里只降级为「无持久观察」。
        console.error('[JobRegistry] 进程意图落库失败:', err);
      }
    }

    const child = spawn(binary, args, { cwd, windowsHide: true, ...detachedIfPosix });

    const job: InternalJob = {
      id,
      command,
      intent,
      output: '',
      truncated: false,
      done: false,
      exitCode: null,
      startedAt: Date.now(),
      pid: child.pid,
      child,
      logStream,
      processId,
      tracker: track?.tracker,
    };

    if (processId && track) {
      job.trackedPromise = track.tracker
        .running(processId, child.pid, logPath)
        .catch(err => console.error('[JobRegistry] 进程 running 落库失败:', err));
    }

    const decOut = createStreamDecoder();
    const decErr = createStreamDecoder();
    const onChunk = (c: Buffer, src: 'out' | 'err') => {
      const text = src === 'out' ? decOut.decode(c) : decErr.decode(c);
      job.output += text;
      if (job.output.length > OUTPUT_CAP) {
        job.output = '…[earlier output dropped]\n' + job.output.slice(-OUTPUT_CAP);
        job.truncated = true;
      }
      // 双写到日志文件（完整输出，无截断）
      if (job.logStream && !job.logStream.destroyed) {
        job.logStream.write(text);
      }
    };
    child.stdout?.on('data', (c: Buffer) => onChunk(c, 'out'));
    child.stderr?.on('data', (c: Buffer) => onChunk(c, 'err'));

    const settle = async (error?: string) => {
      if (processId && job.tracker) {
        try {
          await job.tracker.settleFromExit(processId, {
            exitCode: job.exitCode,
            output: job.output,
            error,
            cancelled: job.cancelled,
          });
        } catch (err) {
          console.error('[JobRegistry] 进程终态落库失败:', err);
        }
      }
      for (const listener of this.settleListeners) {
        try {
          listener(publicJob(job));
        } catch (err) {
          console.error('[JobRegistry] onSettled listener error:', err);
        }
      }
    };

    child.on('close', (code) => {
      job.done = true;
      job.exitCode = code;
      job.finishedAt = Date.now();

      // 关闭日志流
      job.logStream?.end();

      // 通知订阅者（异常隔离）
      for (const listener of this.listeners) {
        try {
          listener(publicJob(job));
        } catch (err) {
          console.error('[JobRegistry] onDone listener error:', err);
        }
      }

      const done = [...this.jobs.values()].filter((x) => x.done);
      if (done.length > DONE_JOB_LIMIT) {
        done.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
        for (const old of done.slice(0, done.length - DONE_JOB_LIMIT)) {
          this.jobs.delete(old.id);
        }
      }

      void settle();
    });
    child.on('error', () => {
      job.done = true;
      job.exitCode = -1;
      job.output += '\n[job error: failed to spawn]';
      job.logStream?.write('\n[job error: failed to spawn]');
      job.logStream?.end();

      // 通知订阅者
      for (const listener of this.listeners) {
        try {
          listener(publicJob(job));
        } catch (err) {
          console.error('[JobRegistry] onDone listener error:', err);
        }
      }

      void settle('failed to spawn');
    });
    this.jobs.set(id, job);
    return id;
  }

  get(id: string): BashJob | null {
    const j = this.jobs.get(id);
    return j ? publicJob(j) : null;
  }

  list(): BashJob[] {
    const cutoff = Date.now() - DONE_RETENTION_MS;
    return [...this.jobs.values()]
      .reverse()
      .filter((j) => !j.done || (j.finishedAt ?? 0) > cutoff)
      .map(publicJob);
  }

  kill(id: string): boolean {
    const j = this.jobs.get(id);
    if (!j) return false;
    if (j.done) return true;
    j.cancelled = true;
    killTree(j.child);
    return true;
  }

  killAll(): void {
    if (!this.killOnExit) {
      console.log('[JobRegistry] killOnExit=false, 跳过终止后台任务（detached 模式）');
      return;
    }
    for (const j of this.jobs.values()) {
      if (!j.done) {
        j.cancelled = true;
        killTree(j.child);
      }
    }
  }
}

function publicJob(job: InternalJob): BashJob {
  const { child: _child, logStream: _stream, tracker: _tracker, trackedPromise: _promise, ...rest } = job;
  return { ...rest };
}
