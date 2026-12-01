/**
 * 后台进程持久化适配器（P3-B）
 *
 * JobRegistry 只负责 spawn / 收集输出 / kill；本适配器负责把生命周期落库：
 *
 *   intent   -> starting   （spawn 之前，先有可查询记录）
 *   running  -> running    （拿到 pid）
 *   settled  -> completed | failed | cancelled | unknown
 *
 * 关键约束：先落库、再 spawn；终态写入幂等，重复完成不会覆盖第一次的结果。
 */

import type { TaskStore } from './store';
import {
  isOpenProcessStatus,
  observeProcess,
  tailOf,
  type SettleProcessInput,
  type TaskProcessRecord,
  type TaskProcessStatus,
} from './processes';

export interface ProcessTrackerDeps {
  store: TaskStore;
  /** 事件转发（可选）：只做内存通知，持久化由 store 负责 */
  notify?: (taskId: string, type: string, data: unknown) => void;
}

export interface ProcessIntentInput {
  taskId: string;
  callId: string;
  command: string;
  cwd: string;
  logPath?: string;
}

/**
 * 绑定到 TaskStore 的进程生命周期写入器。
 * JobRegistry 通过它实现「spawn 前落库」；没有持久任务时（交互式 submit）返回 null，
 * 后台任务退化为原来的纯内存行为。
 */
export class DurableProcessTracker {
  constructor(private readonly deps: ProcessTrackerDeps) {}

  async intent(input: ProcessIntentInput): Promise<TaskProcessRecord | null> {
    const task = await this.deps.store.getTask(input.taskId);
    if (!task || task.status !== 'running') return null;
    const record = await this.deps.store.createProcess({
      taskId: task.id,
      attempt: task.attempt,
      callId: input.callId,
      command: input.command,
      cwd: input.cwd,
      logPath: input.logPath,
    });
    this.deps.notify?.(record.taskId, 'process-intent', {
      processId: record.id,
      callId: record.callId,
      attempt: record.attempt,
    });
    return record;
  }

  async running(processId: string, pid: number | undefined, logPath?: string): Promise<void> {
    const changed = await this.deps.store.markProcessRunning(processId, pid, { logPath });
    if (!changed) return;
    const record = await this.deps.store.getProcess(processId);
    if (record) {
      this.deps.notify?.(record.taskId, 'process-started', {
        processId,
        callId: record.callId,
        pid: record.pid ?? null,
      });
    }
  }

  async settled(processId: string, input: SettleProcessInput): Promise<boolean> {
    const changed = await this.deps.store.finishProcess(processId, input);
    if (!changed) return false;
    const record = await this.deps.store.getProcess(processId);
    if (record) {
      // P3-D：进程终态落库后登记唤醒；幂等键是 (taskId, process_completed, processId, attempt)
      try {
        await this.deps.store.createWakeup({
          taskId: record.taskId,
          reason: 'process_completed',
          sourceId: processId,
          attempt: record.attempt,
        });
      } catch (error) {
        this.deps.notify?.(record.taskId, 'wakeup-error', {
          processId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.deps.notify?.(
        record.taskId,
        record.status === 'completed'
          ? 'process-completed'
          : record.status === 'cancelled'
            ? 'process-cancelled'
            : record.status === 'unknown'
              ? 'process-unknown'
              : 'process-failed',
        {
          processId,
          callId: record.callId,
          exitCode: record.exitCode ?? null,
        },
      );
    }
    return changed;
  }

  /** 把退出码/输出翻译成终态；spawn 失败也走这里。 */
  async settleFromExit(
    processId: string,
    input: { exitCode: number | null; output: string; error?: string; cancelled?: boolean },
  ): Promise<boolean> {
    const status: SettleProcessInput['status'] = input.cancelled
      ? 'cancelled'
      : input.error
        ? 'failed'
        : input.exitCode === 0 || input.exitCode === null && !input.error
          ? 'completed'
          : 'failed';
    const exitCode = input.exitCode;
    return this.settled(processId, {
      status,
      exitCode,
      outputTail: tailOf(input.output),
      error: input.error ?? (status === 'failed' && exitCode !== 0 ? `exit ${exitCode}` : undefined),
    });
  }
}

export type ProcessWaitState = 'waiting' | 'ready' | 'unknown';

export interface ProcessWaitObservation {
  state: ProcessWaitState;
  reason: string;
  /** 仍在运行的进程 */
  open: TaskProcessRecord[];
  /** 已 settle 但还没回注的进程 */
  settled: TaskProcessRecord[];
  /** 无法证明结果的进程 */
  unknown: TaskProcessRecord[];
}

/**
 * 判断一个任务是否还应该等待：全部 settle 才算 ready；
 * 出现 unknown（或全部探测失败）时返回 unknown，让调用方阻塞而不是重跑。
 */
export function observeTaskProcesses(
  records: TaskProcessRecord[],
  now = Date.now(),
  options: { alive?: (pid: number) => boolean; graceMs?: number } = {},
): ProcessWaitObservation {
  const open: TaskProcessRecord[] = [];
  const settled: TaskProcessRecord[] = [];
  const unknown: TaskProcessRecord[] = [];
  const reasons: string[] = [];

  for (const record of records) {
    if (!isOpenProcessStatus(record.status as TaskProcessStatus)) {
      if (record.consumedAt === undefined) settled.push(record);
      continue;
    }
    const observation = observeProcess(record, now, options);
    if (observation.kind === 'running') {
      open.push(record);
      reasons.push(`${record.callId}:${observation.reason}`);
    } else if (observation.kind === 'settled') {
      if (record.consumedAt === undefined) settled.push(record);
    } else {
      unknown.push(record);
      reasons.push(`${record.callId}:${observation.reason}`);
    }
  }

  if (unknown.length > 0) {
    return { state: 'unknown', reason: reasons.join(', '), open, settled, unknown };
  }
  if (open.length > 0) {
    return { state: 'waiting', reason: reasons.join(', '), open, settled, unknown };
  }
  return {
    state: 'ready',
    reason: settled.length > 0 ? 'process-settled' : 'no-open-process',
    open,
    settled,
    unknown,
  };
}
