import type { TaskStore } from './store';

/**
 * 一次执行的所有权凭证。
 *
 * `leaseId` 是每次所有权转移都递增的 fencing token：验证接管、唤醒接管不改变
 * attempt，但一定会换 leaseId。所有写入都带回它，旧 worker 在租约过期后苏醒
 * 也无法覆盖新 worker 的状态。
 */
export interface TaskLease {
  taskId: string;
  workerId: string;
  /** 递增的执行轮次；同一 attempt 内可能发生多次租约接管。 */
  attempt: number;
  /** 租约代次，等于 fencing token；每次 claim / 接管独立递增。 */
  leaseId: number;
  /** 租约到期时间（epoch ms）；到期后任务可被其他 worker 接管。 */
  leaseUntil: number;
}

export interface ClaimOptions {
  /** 指定任务；缺省领取最早可运行的任务。 */
  taskId?: string;
}

export interface NackOptions {
  /** 默认 true：放回队列等下一次 claim（attempt 递增）。false 表示直接判定失败。 */
  retry?: boolean;
}

/**
 * 调度队列的最小契约：领取、续租、终结、归还。
 *
 * 任务创建仍由 TaskStore 负责（单一路径），队列只管理执行所有权，
 * 因此不重复定义 enqueue 的任务模型。
 */
export interface WorkQueue {
  claim(workerId: string, opts?: ClaimOptions): Promise<TaskLease | null>;
  renew(lease: TaskLease): Promise<boolean>;
  ack(lease: TaskLease, result?: unknown): Promise<boolean>;
  nack(lease: TaskLease, reason: string, opts?: NackOptions): Promise<boolean>;
  /** 归还租约而不判定成败：任务重新排队，等下一次 claim。 */
  release(lease: TaskLease): Promise<boolean>;
}

/**
 * 基于 TaskStore 的队列实现：memory 与 sqlite 共用同一套 claim/lease 原语，
 * 换 Postgres 时只需替换 TaskStore，不改调用方。
 */
export class TaskStoreQueue implements WorkQueue {
  constructor(private readonly store: TaskStore) {}

  async claim(workerId: string, opts: ClaimOptions = {}): Promise<TaskLease | null> {
    const task = opts.taskId
      ? await this.store.claimTask(opts.taskId, workerId)
      : await this.store.claimNext(workerId);
    if (!task) return null;
    return {
      taskId: task.id,
      workerId,
      attempt: task.attempt,
      leaseId: task.leaseId ?? 0,
      leaseUntil: task.leaseUntil ?? task.updatedAt,
    };
  }

  async renew(lease: TaskLease): Promise<boolean> {
    return this.store.renewLease(lease.taskId, lease.workerId, lease.attempt, lease.leaseId);
  }

  async ack(lease: TaskLease, result?: unknown): Promise<boolean> {
    return this.store.finishAttempt(
      lease.taskId,
      lease.workerId,
      lease.attempt,
      'completed',
      result,
      lease.leaseId,
    );
  }

  async nack(lease: TaskLease, reason: string, opts: NackOptions = {}): Promise<boolean> {
    if (opts.retry === false) {
      return this.store.finishAttempt(
        lease.taskId,
        lease.workerId,
        lease.attempt,
        'failed',
        { error: reason },
        lease.leaseId,
      );
    }
    if (await this.store.retryAttempt(lease.taskId, lease.workerId, lease.attempt, reason, lease.leaseId)) {
      return true;
    }
    // 已到 maxAttempts：重排队会被拒绝，直接失败，避免任务停在 running 等租约扫描。
    return this.store.finishAttempt(
      lease.taskId,
      lease.workerId,
      lease.attempt,
      'failed',
      { error: reason },
      lease.leaseId,
    );
  }

  async release(lease: TaskLease): Promise<boolean> {
    // 归还语义：任务重新排队，但不写 error、不判定失败。
    return this.store.releaseAttempt(
      lease.taskId,
      lease.workerId,
      lease.attempt,
      'released',
      lease.leaseId,
    );
  }
}
