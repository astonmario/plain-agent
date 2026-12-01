import type { SubagentRequest } from '../subagent/types';
import type { TaskVerificationPolicy } from './verification';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_child'
  | 'waiting_process'
  | 'waiting_user'
  | 'blocked'
  | 'verifying'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TaskRecord {
  id: string;
  parentId?: string;
  rootId: string;
  sessionId: string;
  prompt: string;
  status: TaskStatus;
  /** 已领取的执行轮次；worker 所有权检查必须同时匹配 attempt 和 lease。 */
  attempt: number;
  maxAttempts: number;
  /** Persisted delegation metadata used to recreate sub-agent runs after restart. */
  delegation?: SubagentRequest;
  /** Sub-agent depth relative to the top-level task. */
  depth?: number;
  /** 有限时效的执行所有权，过期后由恢复流程重新领取。 */
  leaseOwner?: string;
  leaseUntil?: number;
  /**
   * 租约代次（fencing token）：每次所有权转移都独立递增，缺省视为 0。
   * 与 attempt 的差异：验证接管、唤醒接管不递增 attempt，但一定递增 leaseId，
   * 因此旧 worker 即使 workerId/attempt 相同也无法覆盖新租约的写入。
   */
  leaseId?: number;
  checkpointId?: string;
  /** Task-level verification policy; undefined means mode='off'. */
  verification?: TaskVerificationPolicy;
  resultSummary?: string;
  resultRef?: string;
  result?: unknown;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
}

export interface TaskEventRecord {
  /** 同一任务内单调递增的序号，用于增量读取事件流。 */
  seq: number;
  taskId: string;
  type: string;
  data: unknown;
  createdAt: number;
}

