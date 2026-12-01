/**
 * 后台进程持久化观察（P3-B）
 *
 * 后台进程的生命周期必须落库，否则 worker 重启后无法回答三个问题：
 * 进程还在跑吗？跑完了吗？还是状态未知？
 *
 * 设计边界（与 docs/long-task-persistence-next-plan.md §2.2 对齐）：
 * - 支持重启后判断「仍在运行 / 已完成 / 状态未知」；
 * - 不承诺跨平台 attach 到已存在进程的实时 stdout；
 * - 不承诺副作用命令 exactly-once；
 * - 状态未知时宁可 blocked，也不自动重复执行。
 */

import { createHash } from 'node:crypto';

export type TaskProcessStatus =
  /** 已写入意图，尚未确认 spawn 成功 */
  | 'starting'
  /** 已拿到 pid，进程仍在运行 */
  | 'running'
  /** 正常退出（exit code 0） */
  | 'completed'
  /** 非零退出、spawn 失败或被信号终止 */
  | 'failed'
  /** 显式取消 / kill */
  | 'cancelled'
  /** 无法证明结果：pid 消失却没有 terminal record，或重启前未确认 spawn */
  | 'unknown';

export const OPEN_PROCESS_STATUSES = ['starting', 'running'] as const;
export const TERMINAL_PROCESS_STATUSES = ['completed', 'failed', 'cancelled', 'unknown'] as const;

export interface TaskProcessRecord {
  id: string;
  taskId: string;
  attempt: number;
  /** 触发该进程的 tool call 标识；与 (taskId, attempt) 一起保证幂等 */
  callId: string;
  command: string;
  cwd: string;
  pid?: number;
  logPath?: string;
  status: TaskProcessStatus;
  exitCode?: number | null;
  outputTail?: string;
  error?: string;
  /** command + cwd 指纹，用于恢复时辅助判断 PID 复用 */
  fingerprint: string;
  startedAt: number;
  finishedAt?: number;
  lastObservedAt: number;
  /** 结果已回注给模型的时刻；保证同一个结果只注入一次。 */
  consumedAt?: number;
}

export interface TaskProcessIntent {
  id?: string;
  taskId: string;
  attempt: number;
  callId: string;
  command: string;
  cwd: string;
  pid?: number;
  logPath?: string;
  startedAt?: number;
}

export type TaskProcessObservationKind = 'running' | 'settled' | 'unknown';

export interface TaskProcessObservation {
  /** running = 继续等待；settled = 有可信终态；unknown = 无法证明，按策略阻塞 */
  kind: TaskProcessObservationKind;
  reason: string;
  record: TaskProcessRecord;
}

export interface SettleProcessInput {
  status: Extract<TaskProcessStatus, 'completed' | 'failed' | 'cancelled' | 'unknown'>;
  exitCode?: number | null;
  outputTail?: string;
  error?: string;
}

/** 判定「进程是否还活着」的默认实现；跨平台可用，但无法识别 PID 复用。 */
export function defaultProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EPERM：进程存在但当前用户无权限发信号
    return code === 'EPERM';
  }
}

export function processFingerprint(command: string, cwd: string): string {
  return createHash('sha1')
    .update(`${cwd}\u0000${command}`)
    .digest('hex')
    .slice(0, 16);
}

export function isOpenProcessStatus(status: TaskProcessStatus): boolean {
  return (OPEN_PROCESS_STATUSES as readonly string[]).includes(status);
}

export function isTerminalProcessStatus(status: TaskProcessStatus): boolean {
  return (TERMINAL_PROCESS_STATUSES as readonly string[]).includes(status);
}

/** 输出尾部截断：DB 只保留可展示的尾部，完整内容仍在日志文件里。 */
export const PROCESS_OUTPUT_TAIL_LIMIT = 4_000;

export function tailOf(output: string, limit = PROCESS_OUTPUT_TAIL_LIMIT): string {
  if (output.length <= limit) return output;
  return `…[earlier output dropped]\n${output.slice(-limit)}`;
}

/**
 * 把一个进程记录判定成运行中 / 已结束 / 未知。
 *
 * `graceMs` 用来吸收「进程已经退出、但 close 回调还没把 terminal record 写完」
 * 的窗口：这个窗口里只看 pid 会误判成 unknown。
 */
export function observeProcess(
  record: TaskProcessRecord,
  now = Date.now(),
  options: {
    alive?: (pid: number) => boolean;
    graceMs?: number;
  } = {},
): TaskProcessObservation {
  if (isTerminalProcessStatus(record.status)) {
    return { kind: 'settled', reason: `process-${record.status}`, record };
  }

  const graceMs = options.graceMs ?? 2_000;
  const alive = options.alive ?? defaultProcessAlive;
  const withinGrace = now - record.lastObservedAt <= graceMs;

  if (record.status === 'starting') {
    // 意图已落库但从未确认 spawn：崩溃可能发生在 spawn 前，也可能在
    // spawn 之后、写 pid 之前，两者不可区分，因此过宽限期后按未知处理。
    if (record.pid === undefined) {
      return withinGrace
        ? { kind: 'running', reason: 'spawn-pending', record }
        : { kind: 'unknown', reason: 'spawn-unconfirmed', record };
    }
    return alive(record.pid)
      ? { kind: 'running', reason: 'alive', record }
      : { kind: 'unknown', reason: 'exited-without-terminal-record', record };
  }

  if (record.pid === undefined) {
    return withinGrace
      ? { kind: 'running', reason: 'pid-missing-pending', record }
      : { kind: 'unknown', reason: 'pid-missing', record };
  }

  if (alive(record.pid)) return { kind: 'running', reason: 'alive', record };
  return withinGrace
    ? { kind: 'running', reason: 'awaiting-terminal-record', record }
    : { kind: 'unknown', reason: 'exited-without-terminal-record', record };
}

/** 汇总给模型看的进程结果文本；只用于唤醒时注入一次。 */
export function formatProcessResults(records: TaskProcessRecord[]): string {
  const lines = records.map(record => {
    const head = `- 进程 ${record.callId}：${record.status}` +
      (record.exitCode === undefined || record.exitCode === null ? '' : `（exit ${record.exitCode}）`) +
      (record.finishedAt ? `，耗时 ${Math.max(0, record.finishedAt - record.startedAt)}ms` : '');
    const reason = record.error ? `\n  原因：${record.error}` : '';
    const tail = record.outputTail?.trim()
      ? `\n  输出尾部：\n${indent(record.outputTail.trimEnd())}`
      : '';
    return head + reason + tail;
  });
  return [
    '后台进程已经结束，下面是它们的持久化结果（每个结果只回注一次）：',
    ...lines,
  ].join('\n');
}

function indent(text: string): string {
  return text.split('\n').map(line => `    ${line}`).join('\n');
}
