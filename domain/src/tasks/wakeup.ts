/**
 * 统一事件唤醒器（P3-D）
 *
 * 把「进程结束 / 审批决策 / 子任务完成 / 手动恢复」收敛成一个入口：
 *
 *   task event / timer
 *     -> materialize wakeup（落库、幂等）
 *     -> claim（带 worker + available_at guard）
 *     -> 判定任务是否满足恢复条件
 *     -> 只调用 TaskOrchestrator.resume()，不直接执行 Agent
 *     -> 不满足条件则释放回 pending，等下一轮（不消耗 attempt）
 *
 * 唤醒器本身不做任何业务判断之外的执行：所有推进都走 resume。
 */

import { randomUUID } from 'node:crypto';
import type { TaskStore } from './store';
import type { TaskStatus } from './types';

export type WakeupReason =
  | 'manual'
  | 'child_completed'
  | 'process_completed'
  | 'approval_granted'
  | 'approval_rejected'
  | 'lease_expired';

export type WakeupStatus = 'pending' | 'claimed' | 'consumed';

export interface TaskWakeupRecord {
  id: string;
  taskId: string;
  reason: WakeupReason;
  /** 幂等键的一部分：进程 id / approval id / 子任务 id 等 */
  sourceId: string;
  attempt: number;
  status: WakeupStatus;
  claimedBy?: string;
  claimedAt?: number;
  consumedAt?: number;
  availableAt: number;
  createdAt: number;
}

export interface TaskWakeupInput {
  id?: string;
  taskId: string;
  reason: WakeupReason;
  sourceId: string;
  attempt: number;
  availableAt?: number;
}

/** 优先级：用户显式决策 > 进程/子任务完成 > 租约恢复 > 手动 */
export const WAKEUP_PRIORITY: Record<WakeupReason, number> = {
  approval_granted: 10,
  approval_rejected: 20,
  process_completed: 30,
  child_completed: 40,
  lease_expired: 50,
  manual: 60,
};

export function wakeupPriority(reason: WakeupReason): number {
  return WAKEUP_PRIORITY[reason] ?? 99;
}

export function newWakeupId(): string {
  return randomUUID();
}

export type WakeupDecision = 'resume' | 'drop' | 'wait';

export interface WakeupCoordinatorDeps {
  store: TaskStore;
  workerId: string;
  /** 唯一推进方式；编排器传入自己的 resume() */
  resume: (taskId: string) => Promise<unknown>;
  /** 可观测性：只在内存转发，持久化由 store 负责 */
  notify?: (taskId: string, type: string, data: unknown) => void;
  /** 条件不满足时的重试延迟 */
  retryDelayMs?: number;
  maxPerDrain?: number;
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set(['completed', 'failed', 'cancelled']);

export class WakeupCoordinator {
  private timer?: ReturnType<typeof setInterval>;
  private draining = false;

  constructor(private readonly deps: WakeupCoordinatorDeps) {}

  async enqueue(input: TaskWakeupInput): Promise<TaskWakeupRecord> {
    return this.deps.store.createWakeup(input);
  }

  /**
   * 处理一轮 pending 唤醒。
   * 返回计数供测试/指标使用；单个失败不影响其他唤醒。
   */
  async drain(): Promise<{ processed: number; dropped: number; waiting: number; failed: number }> {
    if (this.draining) return { processed: 0, dropped: 0, waiting: 0, failed: 0 };
    this.draining = true;
    const result = { processed: 0, dropped: 0, waiting: 0, failed: 0 };
    try {
      const pending = await this.deps.store.listPendingWakeups(this.deps.maxPerDrain ?? 20);
      for (const wakeup of pending) {
        const claimed = await this.deps.store.claimWakeup(wakeup.id, this.deps.workerId);
        if (!claimed) continue;

        let decision: WakeupDecision;
        try {
          decision = await this.adjudicate(wakeup);
        } catch (error) {
          await this.deps.store.releaseWakeup(wakeup.id, this.deps.retryDelayMs);
          this.notify(wakeup.taskId, 'wakeup-error', {
            wakeupId: wakeup.id,
            reason: wakeup.reason,
            error: error instanceof Error ? error.message : String(error),
          });
          result.failed += 1;
          continue;
        }

        if (decision === 'drop') {
          await this.deps.store.consumeWakeup(wakeup.id);
          result.dropped += 1;
          this.notify(wakeup.taskId, 'task-wakeup-dropped', {
            wakeupId: wakeup.id,
            reason: wakeup.reason,
          });
          continue;
        }
        if (decision === 'wait') {
          await this.deps.store.releaseWakeup(wakeup.id, this.deps.retryDelayMs);
          result.waiting += 1;
          this.notify(wakeup.taskId, 'task-wakeup-deferred', {
            wakeupId: wakeup.id,
            reason: wakeup.reason,
          });
          continue;
        }

        try {
          await this.deps.resume(wakeup.taskId);
          await this.deps.store.consumeWakeup(wakeup.id);
          result.processed += 1;
          this.notify(wakeup.taskId, 'task-wakeup-processed', {
            wakeupId: wakeup.id,
            reason: wakeup.reason,
          });
        } catch (error) {
          await this.deps.store.releaseWakeup(wakeup.id, this.deps.retryDelayMs);
          result.failed += 1;
          this.notify(wakeup.taskId, 'wakeup-error', {
            wakeupId: wakeup.id,
            reason: wakeup.reason,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.draining = false;
    }
    return result;
  }

  /** 按固定间隔 drain；unref 不阻止进程退出。 */
  start(intervalMs = 1_500): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.drain().catch(error => {
        this.deps.notify?.('', 'wakeup-error', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, intervalMs);
    const maybeUnref = this.timer as ReturnType<typeof setInterval> & { unref?: () => void };
    maybeUnref.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * 判断一个唤醒现在能不能推进任务：
   * - resume：条件满足；
   * - drop：任务已终态/已不在等待，唤醒作废；
   * - wait：还在等别的条件（例如还有 pending 审批）。
   */
  private async adjudicate(wakeup: TaskWakeupRecord): Promise<WakeupDecision> {
    const task = await this.deps.store.getTask(wakeup.taskId);
    if (!task) return 'drop';
    if (TERMINAL.has(task.status)) return 'drop';

    switch (wakeup.reason) {
      case 'approval_granted':
      case 'approval_rejected': {
        if (task.status === 'running') return 'drop';
        if (task.status !== 'waiting_user') return 'wait';
        const pending = await this.deps.store.listPendingApprovals(wakeup.taskId);
        return pending.length === 0 ? 'resume' : 'wait';
      }
      case 'process_completed': {
        if (task.status === 'running') return 'drop';
        if (task.status !== 'waiting_process') return 'wait';
        const open = await this.deps.store.listOpenProcesses(wakeup.taskId);
        return open.length === 0 ? 'resume' : 'wait';
      }
      case 'child_completed': {
        if (task.status !== 'waiting_child') return 'wait';
        const children = await this.deps.store.listChildren(wakeup.taskId);
        const unfinished = children.filter(child =>
          child.status === 'queued' || child.status === 'running',
        );
        return unfinished.length === 0 ? 'resume' : 'wait';
      }
      case 'lease_expired': {
        return task.status === 'queued' ? 'resume' : 'wait';
      }
      case 'manual': {
        // 手动唤醒只是「按当前状态试一次」，不能绕过还没满足的条件。
        if (task.status === 'waiting_user') {
          const pending = await this.deps.store.listPendingApprovals(wakeup.taskId);
          return pending.length === 0 ? 'resume' : 'wait';
        }
        if (task.status === 'waiting_process') {
          const open = await this.deps.store.listOpenProcesses(wakeup.taskId);
          return open.length === 0 ? 'resume' : 'wait';
        }
        if (task.status === 'waiting_child') {
          const children = await this.deps.store.listChildren(wakeup.taskId);
          const unfinished = children.filter(child =>
            child.status === 'queued' || child.status === 'running',
          );
          return unfinished.length === 0 ? 'resume' : 'wait';
        }
        return task.status === 'queued' ? 'resume' : 'wait';
      }
      default:
        return 'wait';
    }
  }

  private notify(taskId: string, type: string, data: unknown): void {
    this.deps.notify?.(taskId, type, data);
  }
}
