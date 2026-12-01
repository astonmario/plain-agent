import type { TaskEventRecord, TaskRecord, TaskStatus } from './types';
import type { TaskCheckpoint } from './checkpoints';
import type {
  ApprovalDecision,
  TaskApprovalRecord,
  TaskApprovalRequest,
} from './approvals';
import type {
  TaskWakeupInput,
  TaskWakeupRecord,
} from './wakeup';
import type {
  SettleProcessInput,
  TaskProcessIntent,
  TaskProcessRecord,
} from './processes';
import type {
  TaskVerificationRecord,
  VerificationCheckOutcome,
  VerificationCheckSeed,
} from './verification';
import type {
  WorkerHeartbeatPatch,
  WorkerRecord,
  WorkerRegistration,
} from './workers';
import type { SpanRecord } from '../runtime/trace';
import type { LLMCallRecord } from './llm-calls';

export type TaskTerminalStatus = 'completed' | 'failed' | 'cancelled';

export interface ProcessWakeResult {
  task: TaskRecord;
  /** 已 settle 且本次被标记 consumed 的进程记录；结果只应回注这一次。 */
  records: TaskProcessRecord[];
}

/**
 * TaskStore 将任务状态、事件、checkpoint 与验证记录作为同一持久化边界管理。
 *
 * 所有权写入方法接受可选的 `leaseId`（租约代次）：提供时必须与库里一致，
 * 否则视为过期 worker 的写入而拒绝。验证接管与唤醒接管不递增 attempt，
 * 只有 leaseId 能区分前后两次所有权。
 */
export interface TaskStore {
  createTask(task: TaskRecord): Promise<void>;
  saveTask(task: TaskRecord): Promise<void>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  listTasks(filter?: {
    sessionId?: string;
    rootId?: string;
    parentId?: string;
    status?: TaskStatus | TaskStatus[];
  }): Promise<TaskRecord[]>;

  updateTask(taskId: string, patch: Partial<TaskRecord>): Promise<boolean>;
  transition(
    taskId: string,
    from: TaskStatus,
    to: TaskStatus,
    patch?: Partial<TaskRecord>,
  ): Promise<boolean>;
  updateTaskStatus(taskId: string, status: TaskStatus, result?: unknown): Promise<boolean>;
  /**
   * Finish only the exact attempt that still owns the lease.
   * This prevents a stale worker from overwriting a later retry.
   */
  finishAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    status: TaskTerminalStatus,
    result?: unknown,
    leaseId?: number,
  ): Promise<boolean>;
  /** Block only the exact attempt that still owns the lease. */
  blockAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    error?: string,
    leaseId?: number,
  ): Promise<boolean>;
  /** Requeue only the exact attempt that still owns the lease. */
  retryAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    error: string,
    leaseId?: number,
  ): Promise<boolean>;
  /**
   * running -> queued：worker 主动归还租约，不判定失败、不写 error。
   * 与 retryAttempt 的区别只在语义（记录 task-released 事件而不是复用失败原因）。
   */
  releaseAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    reason?: string,
    leaseId?: number,
  ): Promise<boolean>;
  /** Cancel only the exact attempt that still owns the lease. */
  cancelAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    result?: unknown,
    leaseId?: number,
  ): Promise<boolean>;

  /** 原子领取最早可运行任务，并为新 attempt 建立 worker 租约（attempt 与 leaseId 同时递增）。 */
  claimNext(workerId: string): Promise<TaskRecord | null>;
  claimTask(taskId: string, workerId: string): Promise<TaskRecord | null>;
  renewLease(taskId: string, workerId: string, attempt?: number, leaseId?: number): Promise<boolean>;
  releaseLease(taskId: string, workerId: string, attempt?: number, leaseId?: number): Promise<boolean>;
  /**
   * running -> waiting_process：释放租约但保留 attempt 与 checkpoint。
   * Guard: status='running' AND lease_owner AND attempt AND lease 未过期。
   */
  parkAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    reason: string,
    leaseId?: number,
  ): Promise<boolean>;
  /**
   * waiting_process -> running：唤醒时接管租约，attempt 不变但 leaseId 递增。
   * 只有在该任务已无 open 进程时才会成功；同时把已 settle 且未回注的进程记录
   * 标记为 consumed，保证结果只回注一次。
   */
  wakeProcessWait(taskId: string, workerId: string): Promise<ProcessWakeResult | null>;
  /**
   * running -> waiting_user：释放租约，保留 attempt 与 checkpoint，
   * 等用户对 pending approval 做出决定。
   */
  parkForUser(
    taskId: string,
    workerId: string,
    attempt: number,
    reason: string,
    leaseId?: number,
  ): Promise<boolean>;
  /**
   * waiting_user -> running：用户已决策，接管租约继续同一次 attempt（leaseId 递增）。
   * 还有 pending 审批时返回 null。
   */
  wakeFromUser(taskId: string, workerId: string): Promise<TaskRecord | null>;
  /**
   * running -> waiting_child：还有子任务在跑，释放租约等 child_completed 唤醒。
   */
  parkForChild(
    taskId: string,
    workerId: string,
    attempt: number,
    childIds: string[],
    leaseId?: number,
  ): Promise<boolean>;
  /** waiting_child -> running：子任务都结束后接管租约（leaseId 递增）；还有 queued/running 子任务时返回 null。 */
  wakeFromChild(taskId: string, workerId: string): Promise<TaskRecord | null>;
  /** 回收过期租约；普通执行任务排队重试，验证任务保留 attempt 供原地续跑。 */
  recoverExpiredTasks(now?: number): Promise<number>;
  /**
   * Tasks that can be resumed without an external wakeup.
   * Waiting states are intentionally excluded until their wakeup is materialized.
   */
  listRecoverableTasks(now?: number): Promise<TaskRecord[]>;
  listChildren(parentId: string): Promise<TaskRecord[]>;
  /** Return a stable snapshot of a task tree after lease recovery. */
  recoverTaskTree(rootId: string, now?: number): Promise<TaskRecord[]>;

  createCheckpoint(checkpoint: TaskCheckpoint): Promise<void>;
  getCheckpoint(checkpointId: string): Promise<TaskCheckpoint | null>;
  getLatestCheckpoint(taskId: string): Promise<TaskCheckpoint | null>;
  /** 原子写入 checkpoint、更新任务指针并追加事件；guard 用于拒绝过期 worker。 */
  commitCheckpoint(
    taskId: string,
    checkpoint: TaskCheckpoint,
    event: { type: string; data: unknown },
    guard?: { workerId?: string; attempt?: number; leaseId?: number },
  ): Promise<boolean>;

  appendEvent(taskId: string, type: string, data: unknown): Promise<TaskEventRecord>;
  listEvents(taskId: string, afterSeq?: number): Promise<TaskEventRecord[]>;

  /**
   * P3：写一个已结束的 span（trace 观测）。
   * 与任务事件分开存：span 是"花了多久、调用了几次"的度量，
   * 事件是"发生了什么"的状态机记录，两者生命周期不同。
   */
  saveSpan(span: SpanRecord): Promise<void>;
  /** 读 span（按 start 升序）；不给条件时返回最近的 limit 条 */
  listSpans(filter?: { traceId?: string; taskId?: string; limit?: number }): Promise<SpanRecord[]>;

  /**
   * P3：写一条 LLM 调用记录（回放素材）。
   * 与事件/span 分开存：事件记「发生了什么」，span 记「花了多久」，
   * 这里记「模型当时看到的请求和给出的响应」，只有它足够重建一轮对话。
   */
  saveLLMCall(call: LLMCallRecord): Promise<void>;
  /** 读 LLM 调用记录（按 created_at 升序）；不给条件时返回最近的 limit 条 */
  listLLMCalls(filter?: {
    taskId?: string;
    traceId?: string;
    limit?: number;
  }): Promise<LLMCallRecord[]>;

  /**
   * running -> verifying（原子）。
   * 该 (taskId, attempt) 已有 running/interrupted 记录时直接返回它（幂等）。
   * Guard: status='running' AND lease_owner=workerId AND attempt AND lease 未过期。
   */
  beginVerification(
    taskId: string,
    workerId: string,
    attempt: number,
    checks: VerificationCheckSeed[],
    leaseId?: number,
  ): Promise<TaskVerificationRecord | null>;
  getVerification(verificationId: string): Promise<TaskVerificationRecord | null>;
  getLatestVerification(taskId: string, attempt?: number): Promise<TaskVerificationRecord | null>;
  listVerifications(taskId: string): Promise<TaskVerificationRecord[]>;
  /**
   * 恢复路径：只接管租约，不改变 status/attempt，但递增 leaseId。
   * Guard: status='verifying' AND (lease 为空或已过期)。
   */
  claimVerification(
    taskId: string,
    workerId: string,
  ): Promise<{ task: TaskRecord; verification: TaskVerificationRecord } | null>;
  startVerificationCheck(
    verificationId: string,
    index: number,
    workerId: string,
    leaseId?: number,
  ): Promise<boolean>;
  finishVerificationCheck(
    verificationId: string,
    index: number,
    workerId: string,
    outcome: VerificationCheckOutcome,
    leaseId?: number,
  ): Promise<boolean>;
  /**
   * verifying -> completed | failed（原子：证据 + 状态 + 事件 + 释放租约）。
   * 非当前 worker/attempt，或任务已不是 verifying 时返回 null。
   */
  concludeVerification(
    verificationId: string,
    workerId: string,
    input: {
      passed: boolean;
      changedFiles: string[];
      diffHash?: string;
      result?: unknown;
      error?: string;
    },
    leaseId?: number,
  ): Promise<'completed' | 'failed' | null>;

  deleteTasksBySession(sessionId: string): Promise<void>;

  // ---- P2：Worker 注册表 ----

  /** 注册或重启同名 worker：刷新心跳与槽位，保留首次 startedAt。 */
  registerWorker(registration: WorkerRegistration): Promise<WorkerRecord>;
  /** 写入心跳并可选更新槽位/能力；未注册的 worker 返回 false。 */
  heartbeatWorker(workerId: string, patch?: WorkerHeartbeatPatch): Promise<boolean>;
  getWorker(workerId: string): Promise<WorkerRecord | null>;
  /** 按最近心跳升序返回；给出 ttlMs 时只返回未失联的 worker。 */
  listWorkers(opts?: { ttlMs?: number; now?: number }): Promise<WorkerRecord[]>;
  /** 删除心跳超时的 worker 记录，返回条数。 */
  pruneWorkers(ttlMs: number, now?: number): Promise<number>;

  // ---- P3-B：后台进程持久化观察 ----

  /** 写入进程启动意图；同 (taskId, attempt, callId) 幂等，已存在时直接返回它。 */
  createProcess(intent: TaskProcessIntent): Promise<TaskProcessRecord>;
  /** 确认 spawn 成功：starting -> running，写入 pid/日志路径。 */
  markProcessRunning(
    processId: string,
    pid: number | undefined,
    patch?: { logPath?: string; outputTail?: string },
  ): Promise<boolean>;
  /**
   * 写入终态。幂等：已经是终态时返回 false，不覆盖已有 exit code / 输出。
   * 终态与 task-process-* 事件在同一个事务里写入。
   */
  finishProcess(processId: string, outcome: SettleProcessInput): Promise<boolean>;
  /** 刷新观察时间（用于宽限窗口和恢复探测）。 */
  touchProcess(processId: string, patch?: { outputTail?: string; pid?: number }): Promise<boolean>;
  getProcess(processId: string): Promise<TaskProcessRecord | null>;
  getProcessByCall(taskId: string, attempt: number, callId: string): Promise<TaskProcessRecord | null>;
  listProcesses(taskId: string): Promise<TaskProcessRecord[]>;
  /** 未 settle 的进程（starting/running），可按 taskId 过滤。 */
  listOpenProcesses(taskId?: string): Promise<TaskProcessRecord[]>;
  /** settle 但还没回注给模型的进程记录。 */
  listUnconsumedProcesses(taskId: string): Promise<TaskProcessRecord[]>;

  // ---- P3-C：审批与人工问题 ----

  /** 创建审批；同 (taskId, attempt, callId) 且 kind='permission' 时幂等。 */
  createApproval(request: TaskApprovalRequest): Promise<TaskApprovalRecord>;
  getApproval(approvalId: string): Promise<TaskApprovalRecord | null>;
  listApprovals(taskId: string): Promise<TaskApprovalRecord[]>;
  /** pending 且未过期，可按 taskId 过滤（UI 重启后靠它显示待办）。 */
  listPendingApprovals(taskId?: string): Promise<TaskApprovalRecord[]>;
  /** 只允许 pending -> 决策；重复决策或已过期返回 false。 */
  decideApproval(approvalId: string, decision: ApprovalDecision): Promise<boolean>;
  /** 把过期未决策的审批标为 expired，返回条数。 */
  expireApprovals(now?: number): Promise<number>;
  /** 恢复时按 taskId + attempt + callId 找已有审批，避免重新生成 tool call。 */
  findApprovalForCall(
    taskId: string,
    attempt: number,
    callId: string,
  ): Promise<TaskApprovalRecord | null>;

  // ---- P3-D：统一唤醒 ----

  /** 落库唤醒请求；同 (taskId, reason, sourceId, attempt) 幂等。 */
  createWakeup(input: TaskWakeupInput): Promise<TaskWakeupRecord>;
  /** 按优先级返回可处理的 pending 唤醒。 */
  listPendingWakeups(limit?: number): Promise<TaskWakeupRecord[]>;
  /** pending -> claimed（带 worker 与 available_at guard）。 */
  claimWakeup(wakeupId: string, workerId: string): Promise<boolean>;
  /** claimed -> pending，延迟下次可处理时间（保持等待，不消耗重试）。 */
  releaseWakeup(wakeupId: string, delayMs?: number): Promise<boolean>;
  /** 终态：处理完成或确认无需处理。 */
  consumeWakeup(wakeupId: string): Promise<boolean>;
  listWakeups(taskId: string): Promise<TaskWakeupRecord[]>;
}

