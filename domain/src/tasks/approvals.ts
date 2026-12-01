/**
 * 任务审批与人工问题（P3-C）
 *
 * 两类需要人类输入的场景统一到一张记录里：
 * - permission：危险工具的权限确认；
 * - question：ask_question 的业务问题。
 *
 * 关键约束（对应 docs/long-task-persistence-next-plan.md §2.3）：
 * - 审批请求必须落库，进程重启后仍可查询和回答；
 * - 同一个 approval 只能决策一次；
 * - 过期、拒绝、取消都要有明确结果；
 * - stale worker 不能消费新 attempt 的 approval；
 * - 恢复时不能重新生成 tool call ID（审批绑定 callId + attempt）。
 */

import { randomUUID } from 'node:crypto';

export type ApprovalKind = 'permission' | 'question';

export type ApprovalStatus =
  /** 等待用户决定 */
  | 'pending'
  | 'allowed'
  | 'denied'
  /** 超时未决定 */
  | 'expired'
  /** 任务被取消 */
  | 'cancelled';

export interface TaskApprovalRecord {
  id: string;
  taskId: string;
  attempt: number;
  kind: ApprovalKind;
  /** permission：工具名 */
  tool?: string;
  /** permission：工具参数（已序列化） */
  argsJson?: string;
  /** question：问题列表 */
  questionsJson?: string;
  /** 绑定的 tool call，恢复时据此复用同一个调用，不重新生成 ID */
  callId?: string;
  status: ApprovalStatus;
  /** 决策人（cli / desktop / user id） */
  decidedBy?: string;
  /** question 的回答 */
  answerJson?: string;
  reason?: string;
  createdAt: number;
  decidedAt?: number;
  expiresAt: number;
}

export interface TaskApprovalRequest {
  id?: string;
  taskId: string;
  attempt: number;
  kind: ApprovalKind;
  tool?: string;
  args?: unknown;
  questions?: unknown;
  callId?: string;
  expiresAt?: number;
}

export interface ApprovalDecision {
  status: Extract<ApprovalStatus, 'allowed' | 'denied' | 'cancelled'>;
  decidedBy?: string;
  answer?: unknown;
  reason?: string;
}

/** 默认 24 小时；够长到跨重启，又不至于永久挂着一个死审批 */
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1_000;

/** 从 `permissionCheck` 冒泡到编排器的信号：这次工具调用在等用户决定。 */
export class ApprovalRequiredError extends Error {
  readonly name = 'ApprovalRequiredError';

  constructor(
    readonly approvalId: string,
    readonly tool: string,
    readonly callId?: string,
  ) {
    super(`Approval required for tool ${tool} (approval ${approvalId})`);
  }
}

export function isApprovalRequiredError(error: unknown): error is ApprovalRequiredError {
  return error instanceof ApprovalRequiredError;
}

export function approvalExpiresAt(now = Date.now()): number {
  return now + DEFAULT_APPROVAL_TTL_MS;
}

export function describeApproval(record: TaskApprovalRecord): string {
  if (record.kind === 'permission') {
    return `${record.tool ?? 'tool'} 需要授权`;
  }
  return '等待回答的问题';
}

/** 审批是否还能被消费（未过期、未决策） */
export function isPendingApproval(record: TaskApprovalRecord, now = Date.now()): boolean {
  return record.status === 'pending' && record.expiresAt > now;
}

export function newApprovalId(): string {
  return randomUUID();
}
