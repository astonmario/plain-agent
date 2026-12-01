import { randomUUID } from 'node:crypto';
import type { TaskEventRecord, TaskRecord, TaskStatus } from './types';
import type { TaskCheckpoint } from './checkpoints';
import type {
  TaskVerificationRecord,
  VerificationCheckOutcome,
  VerificationCheckSeed,
  VerificationStatus,
} from './verification';
import { canTransition, normalizeTaskStatus } from './transitions';
import type { ProcessWakeResult, TaskStore, TaskTerminalStatus } from './store';
import type {
  SettleProcessInput,
  TaskProcessIntent,
  TaskProcessRecord,
  TaskProcessStatus,
} from './processes';
import { isOpenProcessStatus, processFingerprint } from './processes';
import type {
  ApprovalDecision,
  TaskApprovalRecord,
  TaskApprovalRequest,
} from './approvals';
import { approvalExpiresAt, isPendingApproval, newApprovalId } from './approvals';
import type {
  TaskWakeupInput,
  TaskWakeupRecord,
} from './wakeup';
import { newWakeupId, wakeupPriority } from './wakeup';
import type {
  WorkerHeartbeatPatch,
  WorkerRecord,
  WorkerRegistration,
} from './workers';
import { isWorkerAlive } from './workers';
import type { SpanRecord } from '../runtime/trace';
import type { LLMCallRecord } from './llm-calls';

export const DEFAULT_TASK_LEASE_MS = 60_000;

/** 内存 span 上界：超出后丢弃最旧的 */
const MEMORY_SPAN_LIMIT = 20_000;

/** 内存 LLM 调用记录上界：回放素材同样需要上界，避免长跑进程无界增长 */
const MEMORY_LLM_CALL_LIMIT = 2_000;

const CLAIMABLE: ReadonlySet<TaskStatus> = new Set([
  'queued',
  'running',
]);
/** Lease expiry also scans verifying, which recovers without a new attempt. */
const RECOVERABLE: ReadonlySet<TaskStatus> = new Set([
  'queued',
  'running',
  'verifying',
]);

function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

export class MemoryTaskStore implements TaskStore {
  /** leaseMs 可注入，便于用短租约验证接管行为。 */
  constructor(private readonly leaseMs = DEFAULT_TASK_LEASE_MS) {}

  private tasks = new Map<string, TaskRecord>();
  private events = new Map<string, TaskEventRecord[]>();
  private checkpoints = new Map<string, TaskCheckpoint>();
  private verifications = new Map<string, TaskVerificationRecord>();
  private processes = new Map<string, TaskProcessRecord>();
  private approvals = new Map<string, TaskApprovalRecord>();
  private wakeups = new Map<string, TaskWakeupRecord>();
  private workers = new Map<string, WorkerRecord>();
  private spans: SpanRecord[] = [];
  private llmCalls: LLMCallRecord[] = [];
  private nextSeq = 1;

  async createTask(task: TaskRecord): Promise<void> {
    if (this.tasks.has(task.id)) {
      throw new Error(`Task already exists: ${task.id}`);
    }
    this.tasks.set(task.id, clone(task));
    await this.appendEvent(task.id, 'task-created', { status: task.status });
  }

  async saveTask(task: TaskRecord): Promise<void> {
    if (this.tasks.has(task.id)) {
      this.tasks.set(task.id, {
        ...this.tasks.get(task.id)!,
        ...clone(task),
        updatedAt: Date.now(),
      });
      return;
    }
    await this.createTask(task);
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const task = this.tasks.get(taskId);
    return task ? clone(task) : null;
  }

  async listTasks(filter: {
    sessionId?: string;
    rootId?: string;
    parentId?: string;
    status?: TaskStatus | TaskStatus[];
  } = {}): Promise<TaskRecord[]> {
    const statuses = filter.status
      ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
      : undefined;

    return [...this.tasks.values()]
      .filter(task => !filter.sessionId || task.sessionId === filter.sessionId)
      .filter(task => !filter.rootId || task.rootId === filter.rootId)
      .filter(task => filter.parentId === undefined || task.parentId === filter.parentId)
      .filter(task => !statuses || statuses.has(task.status))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(clone);
  }

  async updateTask(taskId: string, patch: Partial<TaskRecord>): Promise<boolean> {
    const current = this.tasks.get(taskId);
    if (!current) return false;
    this.tasks.set(taskId, { ...current, ...clone(patch), updatedAt: Date.now() });
    return true;
  }

  async transition(
    taskId: string,
    from: TaskStatus,
    to: TaskStatus,
    patch: Partial<TaskRecord> = {},
  ): Promise<boolean> {
    const current = this.tasks.get(taskId);
    if (!current || current.status !== from || !canTransition(from, to)) return false;

    this.tasks.set(taskId, {
      ...current,
      ...clone(patch),
      status: to,
      updatedAt: Date.now(),
    });
    await this.appendEvent(taskId, 'status-changed', { from, to });
    return true;
  }

  async updateTaskStatus(taskId: string, status: TaskStatus, result?: unknown): Promise<boolean> {
    const current = this.tasks.get(taskId);
    if (!current) return false;
    const normalized = normalizeTaskStatus(status);
    if (current.status === normalized) return false;
    const patch: Partial<TaskRecord> = {};
    if (result !== undefined) patch.result = result;
    if (typeof result === 'object' && result !== null) {
      const value = result as Record<string, unknown>;
      if (typeof value.summary === 'string') patch.resultSummary = value.summary;
      if (typeof value.error === 'string') patch.error = value.error;
      if (typeof value.output === 'string' && !patch.resultSummary) {
        patch.resultSummary = value.output.slice(0, 500);
      }
    }
    if (['completed', 'failed', 'cancelled'].includes(normalized)) {
      patch.leaseOwner = undefined;
      patch.leaseUntil = undefined;
    }
    if (!canTransition(current.status, normalized)) return false;
    this.tasks.set(taskId, {
      ...current,
      ...patch,
      status: normalized,
      finishedAt: ['completed', 'failed', 'cancelled'].includes(normalized)
        ? Date.now()
        : current.finishedAt,
      updatedAt: Date.now(),
    });
    await this.appendEvent(taskId, 'status-changed', {
      from: current.status,
      to: normalized,
    });
    return true;
  }

  async finishAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    status: TaskTerminalStatus,
    result?: unknown,
    leaseId?: number,
  ): Promise<boolean> {
    const current = this.tasks.get(taskId);
    if (!current ||
        current.status !== 'running' ||
        current.leaseOwner !== workerId ||
        current.leaseUntil === undefined ||
        current.leaseUntil <= Date.now() ||
        current.attempt !== attempt ||
        !this.leaseMatches(current, leaseId) ||
        !canTransition(current.status, status)) {
      return false;
    }
    if (status === 'completed' && current.verification?.mode === 'required') {
      const passed = [...this.verifications.values()].some(record =>
        record.taskId === taskId && record.attempt === attempt && record.status === 'passed',
      );
      if (!passed) {
        await this.appendEvent(taskId, 'completion-rejected', {
          reason: 'verification-required-but-not-passed',
          attempt,
        });
        return false;
      }
    }
    return this.updateTaskStatus(taskId, status, result);
  }

  async blockAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    error?: string,
    leaseId?: number,
  ): Promise<boolean> {
    const current = this.tasks.get(taskId);
    const now = Date.now();
    if (!current ||
        current.status !== 'running' ||
        current.leaseOwner !== workerId ||
        current.leaseUntil === undefined ||
        current.leaseUntil <= now ||
        current.attempt !== attempt ||
        !this.leaseMatches(current, leaseId) ||
        !canTransition(current.status, 'blocked')) {
      return false;
    }
    this.tasks.set(taskId, {
      ...current,
      status: 'blocked',
      error: error ?? current.error,
      leaseOwner: undefined,
      leaseUntil: undefined,
      updatedAt: now,
    });
    await this.appendEvent(taskId, 'status-changed', {
      from: 'running',
      to: 'blocked',
    });
    return true;
  }

  async retryAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    error: string,
    leaseId?: number,
  ): Promise<boolean> {
    const current = this.tasks.get(taskId);
    if (!current ||
        current.status !== 'running' ||
        current.leaseOwner !== workerId ||
        current.leaseUntil === undefined ||
        current.leaseUntil <= Date.now() ||
        current.attempt !== attempt ||
        !this.leaseMatches(current, leaseId) ||
        current.attempt >= current.maxAttempts ||
        !canTransition(current.status, 'queued')) {
      return false;
    }
    this.tasks.set(taskId, {
      ...current,
      status: 'queued',
      error,
      leaseOwner: undefined,
      leaseUntil: undefined,
      updatedAt: Date.now(),
    });
    await this.appendEvent(taskId, 'status-changed', { from: 'running', to: 'queued' });
    return true;
  }

  async releaseAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    reason = 'released',
    leaseId?: number,
  ): Promise<boolean> {
    const current = this.tasks.get(taskId);
    if (!current ||
        current.status !== 'running' ||
        current.leaseOwner !== workerId ||
        current.leaseUntil === undefined ||
        current.leaseUntil <= Date.now() ||
        current.attempt !== attempt ||
        !this.leaseMatches(current, leaseId) ||
        !canTransition(current.status, 'queued')) {
      return false;
    }
    this.tasks.set(taskId, {
      ...current,
      status: 'queued',
      leaseOwner: undefined,
      leaseUntil: undefined,
      updatedAt: Date.now(),
    });
    await this.appendEvent(taskId, 'task-released', { workerId, attempt, reason });
    return true;
  }

  async cancelAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    result?: unknown,
    leaseId?: number,
  ): Promise<boolean> {
    const current = this.tasks.get(taskId);
    if (!current ||
        (current.status !== 'running' && current.status !== 'verifying') ||
        current.leaseOwner !== workerId ||
        current.attempt !== attempt ||
        !this.leaseMatches(current, leaseId)) {
      return false;
    }
    return this.updateTaskStatus(taskId, 'cancelled', result);
  }

  async claimNext(workerId: string): Promise<TaskRecord | null> {
    const now = Date.now();
    // 只找最早可运行的一条，避免对全部任务排序（压测里 claim 是热点路径）。
    let candidate: TaskRecord | undefined;
    for (const task of this.tasks.values()) {
      const claimable = task.status === 'queued' ||
        (CLAIMABLE.has(task.status) &&
          task.leaseUntil !== undefined &&
          task.leaseUntil <= now);
      if (!claimable) continue;
      if (!candidate || task.createdAt < candidate.createdAt) candidate = task;
    }
    return candidate ? this.claim(candidate.id, workerId, now) : null;
  }

  async claimTask(taskId: string, workerId: string): Promise<TaskRecord | null> {
    return this.claim(taskId, workerId, Date.now());
  }

  private async claim(taskId: string, workerId: string, now: number): Promise<TaskRecord | null> {
    const current = this.tasks.get(taskId);
    if (!current) return null;
    const expired = current.leaseUntil !== undefined && current.leaseUntil <= now;
    if (current.status !== 'queued' && !(CLAIMABLE.has(current.status) && expired)) return null;
    if (current.attempt >= current.maxAttempts) {
      this.tasks.set(taskId, {
        ...current,
        status: 'failed',
        error: current.error ?? `Task exceeded maximum attempts (${current.maxAttempts})`,
        finishedAt: now,
        leaseOwner: undefined,
        leaseUntil: undefined,
        updatedAt: now,
      });
      await this.appendEvent(taskId, 'task-failed', {
        reason: 'max-attempts-exceeded',
        attempt: current.attempt,
      });
      return null;
    }

    // 每次重新领取都递增 attempt 与 leaseId；后续写入需带回相同值以隔离旧 worker。
    const claimed: TaskRecord = {
      ...current,
      status: 'running',
      attempt: current.attempt + 1,
      leaseId: (current.leaseId ?? 0) + 1,
      leaseOwner: workerId,
      leaseUntil: now + this.leaseMs,
      startedAt: current.startedAt ?? now,
      updatedAt: now,
    };
    this.tasks.set(taskId, claimed);
    await this.appendEvent(taskId, 'task-claimed', {
      workerId,
      attempt: claimed.attempt,
      leaseId: claimed.leaseId,
    });
    return clone(claimed);
  }

  async renewLease(
    taskId: string,
    workerId: string,
    attempt?: number,
    leaseId?: number,
  ): Promise<boolean> {
    const current = this.tasks.get(taskId);
    const now = Date.now();
    if (!current ||
        current.leaseOwner !== workerId ||
        (current.status !== 'running' && current.status !== 'verifying') ||
        current.leaseUntil === undefined ||
        current.leaseUntil <= now ||
        (attempt !== undefined && current.attempt !== attempt) ||
        !this.leaseMatches(current, leaseId)) return false;
    current.leaseUntil = now + this.leaseMs;
    current.updatedAt = now;
    return true;
  }

  async releaseLease(
    taskId: string,
    workerId: string,
    attempt?: number,
    leaseId?: number,
  ): Promise<boolean> {
    const current = this.tasks.get(taskId);
    if (!current ||
        current.leaseOwner !== workerId ||
        (attempt !== undefined && current.attempt !== attempt) ||
        !this.leaseMatches(current, leaseId)) return false;
    current.leaseOwner = undefined;
    current.leaseUntil = undefined;
    current.updatedAt = Date.now();
    return true;
  }

  /** 可选的 leaseId 守卫：给了就必须与当前租约代次一致。 */
  private leaseMatches(task: TaskRecord, leaseId?: number): boolean {
    return leaseId === undefined || (task.leaseId ?? 0) === leaseId;
  }

  async recoverExpiredTasks(now = Date.now()): Promise<number> {
    let count = 0;
    for (const current of this.tasks.values()) {
      if (
        current.leaseUntil !== undefined &&
        current.leaseUntil <= now &&
        RECOVERABLE.has(current.status)
      ) {
        if (current.status === 'verifying') {
          // Verification is not a new attempt: release the lease, keep status/attempt.
          const verification = [...this.verifications.values()]
            .filter(record => record.taskId === current.id && record.attempt === current.attempt)
            .sort((a, b) => b.startedAt - a.startedAt)[0];
          current.leaseOwner = undefined;
          current.leaseUntil = undefined;
          current.updatedAt = now;
          if (verification) {
            if (verification.status === 'running') verification.status = 'interrupted';
            for (const check of verification.checks) {
              if (check.status === 'running') {
                check.status = 'interrupted';
                check.finishedAt = now;
              }
            }
          }
          count++;
          await this.appendEvent(current.id, 'lease-expired', {
            recoveredAt: now,
            nextStatus: 'verifying',
          });
          await this.appendEvent(current.id, 'verification-interrupted', {
            attempt: current.attempt,
          });
          continue;
        }

        const exhausted = current.attempt >= current.maxAttempts;
        current.status = exhausted ? 'failed' : 'queued';
        current.leaseOwner = undefined;
        current.leaseUntil = undefined;
        if (exhausted) {
          current.error = current.error ?? `Task exceeded maximum attempts (${current.maxAttempts})`;
          current.finishedAt = now;
        }
        current.updatedAt = now;
        count++;
        await this.appendEvent(current.id, 'lease-expired', {
          recoveredAt: now,
          nextStatus: current.status,
        });
        if (exhausted) {
          await this.appendEvent(current.id, 'task-failed', {
            reason: 'max-attempts-exceeded',
            attempt: current.attempt,
          });
        }
      }
    }
    return count;
  }

  async listRecoverableTasks(now = Date.now()): Promise<TaskRecord[]> {
    return [...this.tasks.values()]
      .filter(task =>
        task.status === 'queued' ||
        (task.status === 'running' &&
          task.leaseUntil !== undefined &&
          task.leaseUntil <= now) ||
        (task.status === 'verifying' &&
          (task.leaseUntil === undefined || task.leaseUntil <= now)),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(clone);
  }

  async listChildren(parentId: string): Promise<TaskRecord[]> {
    return this.listTasks({ parentId });
  }

  async recoverTaskTree(rootId: string, now = Date.now()): Promise<TaskRecord[]> {
    await this.recoverExpiredTasks(now);
    return this.listTasks({ rootId });
  }

  async createCheckpoint(checkpoint: TaskCheckpoint): Promise<void> {
    if (!this.tasks.has(checkpoint.taskId)) {
      throw new Error(`Task not found: ${checkpoint.taskId}`);
    }
    if (this.checkpoints.has(checkpoint.id)) {
      throw new Error(`Checkpoint already exists: ${checkpoint.id}`);
    }
    this.checkpoints.set(checkpoint.id, clone(checkpoint));
  }

  async getCheckpoint(checkpointId: string): Promise<TaskCheckpoint | null> {
    const checkpoint = this.checkpoints.get(checkpointId);
    return checkpoint ? clone(checkpoint) : null;
  }

  async getLatestCheckpoint(taskId: string): Promise<TaskCheckpoint | null> {
    const checkpoints = [...this.checkpoints.values()]
      .filter(checkpoint => checkpoint.taskId === taskId)
      .sort((a, b) => b.createdAt - a.createdAt);
    return checkpoints[0] ? clone(checkpoints[0]) : null;
  }

  async commitCheckpoint(
    taskId: string,
    checkpoint: TaskCheckpoint,
    event: { type: string; data: unknown },
    guard?: { workerId?: string; attempt?: number; leaseId?: number },
  ): Promise<boolean> {
    // 内存实现同步校验并更新同一份记录，保持与 SQLite 的事务语义一致。
    const current = this.tasks.get(taskId);
    if (!current || checkpoint.taskId !== taskId) return false;
    if (!this.leaseMatches(current, guard?.leaseId)) return false;
    if (
      guard?.attempt !== undefined &&
      (current.attempt !== guard.attempt ||
        current.status !== 'running' ||
        (guard.workerId !== undefined && current.leaseOwner !== guard.workerId) ||
        current.leaseUntil === undefined ||
        current.leaseUntil <= Date.now())
    ) return false;
    if (this.checkpoints.has(checkpoint.id)) return false;
    this.checkpoints.set(checkpoint.id, clone(checkpoint));
    current.checkpointId = checkpoint.id;
    current.updatedAt = Date.now();
    await this.appendEvent(taskId, event.type, event.data);
    return true;
  }

  async beginVerification(
    taskId: string,
    workerId: string,
    attempt: number,
    checks: VerificationCheckSeed[],
    leaseId?: number,
  ): Promise<TaskVerificationRecord | null> {
    if (checks.length === 0) return null;
    const now = Date.now();
    const current = this.tasks.get(taskId);
    if (
      !current ||
      current.status !== 'running' ||
      current.leaseOwner !== workerId ||
      current.attempt !== attempt ||
      current.leaseUntil === undefined ||
      current.leaseUntil <= now ||
      !this.leaseMatches(current, leaseId)
    ) {
      return null;
    }

    const existing = [...this.verifications.values()].find(record =>
      record.taskId === taskId &&
      record.attempt === attempt &&
      (record.status === 'running' || record.status === 'interrupted'),
    );
    if (existing) return clone(existing);

    const record: TaskVerificationRecord = {
      id: randomUUID(),
      taskId,
      attempt,
      status: 'running',
      checks: checks.map(check => ({
        index: check.index,
        name: check.name,
        kind: check.kind,
        command: check.command,
        status: 'pending',
      })),
      changedFiles: [],
      startedAt: now,
    };
    this.verifications.set(record.id, record);
    current.status = 'verifying';
    current.updatedAt = now;
    await this.appendEvent(taskId, 'status-changed', { from: 'running', to: 'verifying' });
    await this.appendEvent(taskId, 'verification-started', {
      verificationId: record.id,
      attempt,
    });
    return clone(record);
  }

  async getVerification(verificationId: string): Promise<TaskVerificationRecord | null> {
    const record = this.verifications.get(verificationId);
    return record ? clone(record) : null;
  }

  async getLatestVerification(
    taskId: string,
    attempt?: number,
  ): Promise<TaskVerificationRecord | null> {
    const record = [...this.verifications.values()]
      .filter(candidate =>
        candidate.taskId === taskId &&
        (attempt === undefined || candidate.attempt === attempt),
      )
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    return record ? clone(record) : null;
  }

  async listVerifications(taskId: string): Promise<TaskVerificationRecord[]> {
    return [...this.verifications.values()]
      .filter(record => record.taskId === taskId)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(clone);
  }

  async claimVerification(
    taskId: string,
    workerId: string,
  ): Promise<{ task: TaskRecord; verification: TaskVerificationRecord } | null> {
    const now = Date.now();
    const current = this.tasks.get(taskId);
    const free = current && current.status === 'verifying' &&
      (current.leaseOwner === undefined ||
        current.leaseUntil === undefined ||
        current.leaseUntil <= now);
    if (!current || !free) return null;

    // 验证接管仅转移租约，不递增 attempt，避免重复执行 Agent 主流程；
    // 但 leaseId 必须递增，否则旧 worker 的写入仍会通过 fencing 校验。
    const verification = [...this.verifications.values()]
      .filter(record => record.taskId === taskId && record.attempt === current.attempt)
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!verification) return null;

    current.leaseOwner = workerId;
    current.leaseUntil = now + this.leaseMs;
    current.leaseId = (current.leaseId ?? 0) + 1;
    current.updatedAt = now;
    if (verification.status === 'interrupted') verification.status = 'running';
    await this.appendEvent(taskId, 'verification-claimed', {
      workerId,
      verificationId: verification.id,
      attempt: current.attempt,
      leaseId: current.leaseId,
    });
    return { task: clone(current), verification: clone(verification) };
  }

  async startVerificationCheck(
    verificationId: string,
    index: number,
    workerId: string,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const record = this.verifications.get(verificationId);
    if (!record || !this.canDriveVerification(record, workerId, now, leaseId)) return false;
    const check = record.checks.find(candidate => candidate.index === index);
    if (!check || !['pending', 'running', 'interrupted'].includes(check.status)) return false;
    check.status = 'running';
    check.startedAt = now;
    check.error = undefined;
    await this.appendEvent(record.taskId, 'verification-check-started', {
      verificationId,
      index,
    });
    return true;
  }

  async finishVerificationCheck(
    verificationId: string,
    index: number,
    workerId: string,
    outcome: VerificationCheckOutcome,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const record = this.verifications.get(verificationId);
    if (!record || !this.canDriveVerification(record, workerId, now, leaseId)) return false;
    const check = record.checks.find(candidate => candidate.index === index);
    if (!check || check.status !== 'running') return false;
    check.status = outcome.status;
    check.exitCode = outcome.exitCode ?? undefined;
    check.outputRef = outcome.outputRef;
    check.outputTail = outcome.outputTail;
    check.durationMs = outcome.durationMs;
    check.error = outcome.error;
    check.finishedAt = now;
    await this.appendEvent(record.taskId, 'verification-check-completed', {
      verificationId,
      index,
      status: outcome.status,
      exitCode: outcome.exitCode ?? null,
    });
    return true;
  }

  async concludeVerification(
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
  ): Promise<'completed' | 'failed' | null> {
    const now = Date.now();
    const record = this.verifications.get(verificationId);
    if (!record || !this.canDriveVerification(record, workerId, now, leaseId)) return null;
    const task = this.tasks.get(record.taskId);
    if (!task || task.status !== 'verifying' || task.leaseOwner !== workerId) return null;

    if (!input.passed) {
      for (const check of record.checks) {
        if (check.status === 'pending' || check.status === 'interrupted') {
          check.status = 'skipped';
          check.finishedAt = now;
        }
      }
    }
    record.status = input.passed ? 'passed' : 'failed';
    record.changedFiles = [...input.changedFiles];
    record.diffHash = input.diffHash;
    record.error = input.error;
    record.finishedAt = now;

    const finalStatus = input.passed ? 'completed' : 'failed';
    const patch: Partial<TaskRecord> = {
      status: finalStatus,
      finishedAt: now,
      leaseOwner: undefined,
      leaseUntil: undefined,
      updatedAt: now,
    };
    if (input.result !== undefined) {
      patch.result = input.result;
      if (typeof input.result === 'object' && input.result !== null) {
        const value = input.result as Record<string, unknown>;
        if (typeof value.summary === 'string') patch.resultSummary = value.summary;
        else if (typeof value.output === 'string') patch.resultSummary = value.output.slice(0, 500);
      }
    }
    if (input.error !== undefined) patch.error = input.error;
    Object.assign(task, patch);

    await this.appendEvent(task.id, 'status-changed', { from: 'verifying', to: finalStatus });
    await this.appendEvent(
      task.id,
      input.passed ? 'verification-completed' : 'verification-failed',
      input.passed
        ? { verificationId, changedFiles: input.changedFiles, diffHash: input.diffHash ?? null }
        : { verificationId, error: input.error ?? 'verification-failed' },
    );
    await this.appendEvent(
      task.id,
      input.passed ? 'task-completed' : 'task-failed',
      input.passed
        ? { verificationId }
        : { verificationId, error: input.error ?? 'verification-failed' },
    );
    return finalStatus;
  }

  private canDriveVerification(
    record: TaskVerificationRecord,
    workerId: string,
    now: number,
    leaseId?: number,
  ): boolean {
    const task = this.tasks.get(record.taskId);
    return Boolean(
      task &&
      record.status === 'running' &&
      task.status === 'verifying' &&
      task.attempt === record.attempt &&
      task.leaseOwner === workerId &&
      task.leaseUntil !== undefined &&
      task.leaseUntil > now &&
      this.leaseMatches(task, leaseId),
    );
  }

  async parkAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    reason: string,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    if (task.leaseOwner !== workerId || task.attempt !== attempt) return false;
    if (!this.leaseMatches(task, leaseId)) return false;
    if (task.leaseUntil === undefined || task.leaseUntil <= now) return false;
    task.status = 'waiting_process';
    task.leaseOwner = undefined;
    task.leaseUntil = undefined;
    task.updatedAt = now;
    await this.appendEvent(taskId, 'status-changed', {
      from: 'running',
      to: 'waiting_process',
    });
    await this.appendEvent(taskId, 'task-waiting-process', { attempt, reason });
    return true;
  }

  async wakeProcessWait(taskId: string, workerId: string): Promise<ProcessWakeResult | null> {
    const now = Date.now();
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'waiting_process') return null;
    if (task.leaseUntil !== undefined && task.leaseUntil > now) return null;

    const open = [...this.processes.values()].some(
      record => record.taskId === taskId && isOpenProcessStatus(record.status),
    );
    if (open) return null;

    const records = [...this.processes.values()]
      .filter(record => record.taskId === taskId && record.consumedAt === undefined)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(clone);

    task.status = 'running';
    task.leaseOwner = workerId;
    task.leaseUntil = now + this.leaseMs;
    task.leaseId = (task.leaseId ?? 0) + 1;
    task.updatedAt = now;
    for (const record of records) {
      const stored = this.processes.get(record.id);
      if (stored) stored.consumedAt = now;
    }

    await this.appendEvent(taskId, 'status-changed', {
      from: 'waiting_process',
      to: 'running',
    });
    await this.appendEvent(taskId, 'task-woken', {
      attempt: task.attempt,
      reason: 'process-completed',
      processes: records.map(record => ({
        callId: record.callId,
        status: record.status,
        exitCode: record.exitCode ?? null,
      })),
    });
    return {
      task: clone(task),
      records: records.map(record => ({ ...record, consumedAt: now })),
    };
  }

  async createProcess(intent: TaskProcessIntent): Promise<TaskProcessRecord> {
    const existing = [...this.processes.values()].find(
      record =>
        record.taskId === intent.taskId &&
        record.attempt === intent.attempt &&
        record.callId === intent.callId,
    );
    if (existing) return clone(existing);

    const now = Date.now();
    const record: TaskProcessRecord = {
      id: intent.id ?? randomUUID(),
      taskId: intent.taskId,
      attempt: intent.attempt,
      callId: intent.callId,
      command: intent.command,
      cwd: intent.cwd,
      pid: intent.pid,
      logPath: intent.logPath,
      status: 'starting',
      fingerprint: processFingerprint(intent.command, intent.cwd),
      startedAt: intent.startedAt ?? now,
      lastObservedAt: now,
    };
    this.processes.set(record.id, record);
    await this.appendEvent(intent.taskId, 'process-intent', {
      processId: record.id,
      callId: record.callId,
      attempt: record.attempt,
      command: record.command,
    });
    return clone(record);
  }

  async markProcessRunning(
    processId: string,
    pid: number | undefined,
    patch: { logPath?: string; outputTail?: string } = {},
  ): Promise<boolean> {
    const record = this.processes.get(processId);
    if (!record || record.status !== 'starting') return false;
    record.status = 'running';
    if (pid !== undefined) record.pid = pid;
    if (patch.logPath !== undefined) record.logPath = patch.logPath;
    if (patch.outputTail !== undefined) record.outputTail = patch.outputTail;
    record.lastObservedAt = Date.now();
    await this.appendEvent(record.taskId, 'process-started', {
      processId,
      callId: record.callId,
      attempt: record.attempt,
      pid: record.pid ?? null,
    });
    return true;
  }

  async finishProcess(processId: string, outcome: SettleProcessInput): Promise<boolean> {
    const record = this.processes.get(processId);
    if (!record || !isOpenProcessStatus(record.status)) return false;
    const now = Date.now();
    record.status = outcome.status;
    if (outcome.exitCode !== undefined) record.exitCode = outcome.exitCode;
    if (outcome.outputTail !== undefined) record.outputTail = outcome.outputTail;
    if (outcome.error !== undefined) record.error = outcome.error;
    record.finishedAt = now;
    record.lastObservedAt = now;
    const eventType = outcome.status === 'completed'
      ? 'process-completed'
      : outcome.status === 'cancelled'
        ? 'process-cancelled'
        : outcome.status === 'unknown'
          ? 'process-unknown'
          : 'process-failed';
    await this.appendEvent(record.taskId, eventType, {
      processId,
      callId: record.callId,
      attempt: record.attempt,
      exitCode: outcome.exitCode ?? null,
      error: outcome.error ?? null,
    });
    return true;
  }

  async touchProcess(
    processId: string,
    patch: { outputTail?: string; pid?: number } = {},
  ): Promise<boolean> {
    const record = this.processes.get(processId);
    if (!record) return false;
    record.lastObservedAt = Date.now();
    if (patch.outputTail !== undefined) record.outputTail = patch.outputTail;
    if (patch.pid !== undefined) record.pid = patch.pid;
    return true;
  }

  async getProcess(processId: string): Promise<TaskProcessRecord | null> {
    const record = this.processes.get(processId);
    return record ? clone(record) : null;
  }

  async getProcessByCall(
    taskId: string,
    attempt: number,
    callId: string,
  ): Promise<TaskProcessRecord | null> {
    const record = [...this.processes.values()].find(
      candidate =>
        candidate.taskId === taskId &&
        candidate.attempt === attempt &&
        candidate.callId === callId,
    );
    return record ? clone(record) : null;
  }

  async listProcesses(taskId: string): Promise<TaskProcessRecord[]> {
    return [...this.processes.values()]
      .filter(record => record.taskId === taskId)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(clone);
  }

  async listOpenProcesses(taskId?: string): Promise<TaskProcessRecord[]> {
    return [...this.processes.values()]
      .filter(record =>
        isOpenProcessStatus(record.status as TaskProcessStatus) &&
        (taskId === undefined || record.taskId === taskId),
      )
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(clone);
  }

  async listUnconsumedProcesses(taskId: string): Promise<TaskProcessRecord[]> {
    return [...this.processes.values()]
      .filter(record =>
        record.taskId === taskId &&
        record.consumedAt === undefined &&
        !isOpenProcessStatus(record.status),
      )
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(clone);
  }

  async parkForUser(
    taskId: string,
    workerId: string,
    attempt: number,
    reason: string,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    if (task.leaseOwner !== workerId || task.attempt !== attempt) return false;
    if (!this.leaseMatches(task, leaseId)) return false;
    if (task.leaseUntil === undefined || task.leaseUntil <= now) return false;
    task.status = 'waiting_user';
    task.leaseOwner = undefined;
    task.leaseUntil = undefined;
    task.updatedAt = now;
    await this.appendEvent(taskId, 'status-changed', {
      from: 'running',
      to: 'waiting_user',
    });
    await this.appendEvent(taskId, 'task-waiting-user', { attempt, reason });
    return true;
  }

  async wakeFromUser(taskId: string, workerId: string): Promise<TaskRecord | null> {
    const now = Date.now();
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'waiting_user') return null;
    if (task.leaseUntil !== undefined && task.leaseUntil > now) return null;
    const pending = [...this.approvals.values()].some(
      record => record.taskId === taskId && isPendingApproval(record, now),
    );
    if (pending) return null;
    task.status = 'running';
    task.leaseOwner = workerId;
    task.leaseUntil = now + this.leaseMs;
    task.leaseId = (task.leaseId ?? 0) + 1;
    task.updatedAt = now;
    await this.appendEvent(taskId, 'status-changed', {
      from: 'waiting_user',
      to: 'running',
    });
    await this.appendEvent(taskId, 'task-woken', {
      attempt: task.attempt,
      reason: 'approval-decided',
    });
    return clone(task);
  }

  async parkForChild(
    taskId: string,
    workerId: string,
    attempt: number,
    childIds: string[],
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return false;
    if (task.leaseOwner !== workerId || task.attempt !== attempt) return false;
    if (!this.leaseMatches(task, leaseId)) return false;
    if (task.leaseUntil === undefined || task.leaseUntil <= now) return false;
    task.status = 'waiting_child';
    task.leaseOwner = undefined;
    task.leaseUntil = undefined;
    task.updatedAt = now;
    await this.appendEvent(taskId, 'status-changed', {
      from: 'running',
      to: 'waiting_child',
    });
    await this.appendEvent(taskId, 'task-waiting-child', { attempt, childIds });
    return true;
  }

  async wakeFromChild(taskId: string, workerId: string): Promise<TaskRecord | null> {
    const now = Date.now();
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'waiting_child') return null;
    if (task.leaseUntil !== undefined && task.leaseUntil > now) return null;
    const unfinished = [...this.tasks.values()].some(
      candidate =>
        candidate.parentId === taskId &&
        (candidate.status === 'queued' || candidate.status === 'running'),
    );
    if (unfinished) return null;
    task.status = 'running';
    task.leaseOwner = workerId;
    task.leaseUntil = now + this.leaseMs;
    task.leaseId = (task.leaseId ?? 0) + 1;
    task.updatedAt = now;
    await this.appendEvent(taskId, 'status-changed', {
      from: 'waiting_child',
      to: 'running',
    });
    await this.appendEvent(taskId, 'task-woken', {
      attempt: task.attempt,
      reason: 'child-completed',
    });
    return clone(task);
  }

  async createApproval(request: TaskApprovalRequest): Promise<TaskApprovalRecord> {
    if (request.kind === 'permission' && request.callId) {
      const existing = await this.findApprovalForCall(
        request.taskId,
        request.attempt,
        request.callId,
      );
      if (existing) return existing;
    }
    const now = Date.now();
    const record: TaskApprovalRecord = {
      id: request.id ?? newApprovalId(),
      taskId: request.taskId,
      attempt: request.attempt,
      kind: request.kind,
      tool: request.tool,
      argsJson: request.args === undefined ? undefined : JSON.stringify(request.args),
      questionsJson: request.questions === undefined
        ? undefined
        : JSON.stringify(request.questions),
      callId: request.callId,
      status: 'pending',
      createdAt: now,
      expiresAt: request.expiresAt ?? approvalExpiresAt(now),
    };
    this.approvals.set(record.id, record);
    await this.appendEvent(request.taskId, 'approval-required', {
      approvalId: record.id,
      attempt: record.attempt,
      kind: record.kind,
      tool: record.tool ?? null,
      callId: record.callId ?? null,
      expiresAt: record.expiresAt,
    });
    return clone(record);
  }

  async getApproval(approvalId: string): Promise<TaskApprovalRecord | null> {
    const record = this.approvals.get(approvalId);
    return record ? clone(record) : null;
  }

  async listApprovals(taskId: string): Promise<TaskApprovalRecord[]> {
    return [...this.approvals.values()]
      .filter(record => record.taskId === taskId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(clone);
  }

  async listPendingApprovals(taskId?: string): Promise<TaskApprovalRecord[]> {
    const now = Date.now();
    return [...this.approvals.values()]
      .filter(record =>
        isPendingApproval(record, now) &&
        (taskId === undefined || record.taskId === taskId),
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(clone);
  }

  async decideApproval(approvalId: string, decision: ApprovalDecision): Promise<boolean> {
    const now = Date.now();
    const record = this.approvals.get(approvalId);
    if (!record || !isPendingApproval(record, now)) return false;
    record.status = decision.status;
    record.decidedBy = decision.decidedBy;
    record.answerJson = decision.answer === undefined
      ? undefined
      : JSON.stringify(decision.answer);
    record.reason = decision.reason;
    record.decidedAt = now;
    await this.appendEvent(record.taskId, 'approval-decided', {
      approvalId,
      status: decision.status,
      decidedBy: decision.decidedBy ?? null,
      attempt: record.attempt,
    });
    return true;
  }

  async expireApprovals(now = Date.now()): Promise<number> {
    let expired = 0;
    for (const record of this.approvals.values()) {
      if (record.status !== 'pending' || record.expiresAt > now) continue;
      record.status = 'expired';
      record.decidedAt = now;
      expired++;
      await this.appendEvent(record.taskId, 'approval-expired', {
        approvalId: record.id,
      });
    }
    return expired;
  }

  async findApprovalForCall(
    taskId: string,
    attempt: number,
    callId: string,
  ): Promise<TaskApprovalRecord | null> {
    const record = [...this.approvals.values()]
      .filter(candidate =>
        candidate.taskId === taskId &&
        candidate.attempt === attempt &&
        candidate.callId === callId,
      )
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    return record ? clone(record) : null;
  }

  async createWakeup(input: TaskWakeupInput): Promise<TaskWakeupRecord> {
    const existing = [...this.wakeups.values()].find(record =>
      record.taskId === input.taskId &&
      record.reason === input.reason &&
      record.sourceId === input.sourceId &&
      record.attempt === input.attempt,
    );
    if (existing) return clone(existing);

    const now = Date.now();
    const record: TaskWakeupRecord = {
      id: input.id ?? newWakeupId(),
      taskId: input.taskId,
      reason: input.reason,
      sourceId: input.sourceId,
      attempt: input.attempt,
      status: 'pending',
      availableAt: input.availableAt ?? now,
      createdAt: now,
    };
    this.wakeups.set(record.id, record);
    await this.appendEvent(input.taskId, 'task-wakeup-enqueued', {
      wakeupId: record.id,
      reason: record.reason,
      sourceId: record.sourceId,
      attempt: record.attempt,
    });
    return clone(record);
  }

  async listPendingWakeups(limit = 20): Promise<TaskWakeupRecord[]> {
    const now = Date.now();
    return [...this.wakeups.values()]
      .filter(record => record.status === 'pending' && record.availableAt <= now)
      .sort((a, b) =>
        wakeupPriority(a.reason) - wakeupPriority(b.reason) || a.createdAt - b.createdAt,
      )
      .slice(0, Math.max(1, limit))
      .map(clone);
  }

  async claimWakeup(wakeupId: string, workerId: string): Promise<boolean> {
    const now = Date.now();
    const record = this.wakeups.get(wakeupId);
    if (!record || record.status !== 'pending' || record.availableAt > now) return false;
    record.status = 'claimed';
    record.claimedBy = workerId;
    record.claimedAt = now;
    return true;
  }

  async releaseWakeup(wakeupId: string, delayMs = 1_000): Promise<boolean> {
    const record = this.wakeups.get(wakeupId);
    if (!record || record.status !== 'claimed') return false;
    record.status = 'pending';
    record.claimedBy = undefined;
    record.claimedAt = undefined;
    record.availableAt = Date.now() + Math.max(0, delayMs);
    return true;
  }

  async consumeWakeup(wakeupId: string): Promise<boolean> {
    const record = this.wakeups.get(wakeupId);
    if (!record || (record.status !== 'pending' && record.status !== 'claimed')) return false;
    record.status = 'consumed';
    record.consumedAt = Date.now();
    record.claimedBy = undefined;
    return true;
  }

  async listWakeups(taskId: string): Promise<TaskWakeupRecord[]> {
    return [...this.wakeups.values()]
      .filter(record => record.taskId === taskId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(clone);
  }

  async registerWorker(registration: WorkerRegistration): Promise<WorkerRecord> {
    const now = Date.now();
    const existing = this.workers.get(registration.workerId);
    const record: WorkerRecord = {
      workerId: registration.workerId,
      capabilities: clone(registration.capabilities),
      slots: registration.slots,
      active: registration.active,
      startedAt: existing?.startedAt ?? now,
      heartbeatAt: now,
    };
    this.workers.set(record.workerId, record);
    return clone(record);
  }

  async heartbeatWorker(
    workerId: string,
    patch: WorkerHeartbeatPatch = {},
  ): Promise<boolean> {
    const record = this.workers.get(workerId);
    if (!record) return false;
    if (patch.capabilities) record.capabilities = clone(patch.capabilities);
    if (patch.slots !== undefined) record.slots = patch.slots;
    if (patch.active !== undefined) record.active = patch.active;
    record.heartbeatAt = Date.now();
    return true;
  }

  async getWorker(workerId: string): Promise<WorkerRecord | null> {
    const record = this.workers.get(workerId);
    return record ? clone(record) : null;
  }

  async listWorkers(
    opts: { ttlMs?: number; now?: number } = {},
  ): Promise<WorkerRecord[]> {
    const now = opts.now ?? Date.now();
    return [...this.workers.values()]
      .filter(record => opts.ttlMs === undefined || isWorkerAlive(record, now, opts.ttlMs))
      .sort((a, b) => a.heartbeatAt - b.heartbeatAt || a.workerId.localeCompare(b.workerId))
      .map(clone);
  }

  async pruneWorkers(ttlMs: number, now = Date.now()): Promise<number> {
    let removed = 0;
    for (const [workerId, record] of this.workers) {
      if (isWorkerAlive(record, now, ttlMs)) continue;
      this.workers.delete(workerId);
      removed++;
    }
    return removed;
  }

  async appendEvent(taskId: string, type: string, data: unknown): Promise<TaskEventRecord> {
    const event: TaskEventRecord = {
      seq: this.nextSeq++,
      taskId,
      type,
      data: clone(data),
      createdAt: Date.now(),
    };
    const events = this.events.get(taskId) ?? [];
    events.push(event);
    this.events.set(taskId, events);
    return clone(event);
  }

  async listEvents(taskId: string, afterSeq = 0): Promise<TaskEventRecord[]> {
    return (this.events.get(taskId) ?? [])
      .filter(event => event.seq > afterSeq)
      .map(clone);
  }

  async saveSpan(span: SpanRecord): Promise<void> {
    this.spans.push(clone(span));
    // 内存实现同样要有上界，否则长时间运行的进程会一直涨
    if (this.spans.length > MEMORY_SPAN_LIMIT) {
      this.spans.splice(0, this.spans.length - MEMORY_SPAN_LIMIT);
    }
  }

  async listSpans(filter: { traceId?: string; taskId?: string; limit?: number } = {}): Promise<SpanRecord[]> {
    const limit = Math.max(1, filter.limit ?? 200);
    return this.spans
      .filter(span => !filter.traceId || span.traceId === filter.traceId)
      .filter(span => !filter.taskId || span.taskId === filter.taskId)
      .sort((a, b) => a.start - b.start)
      .slice(-limit)
      .map(clone);
  }

  async saveLLMCall(call: LLMCallRecord): Promise<void> {
    this.llmCalls.push(clone(call));
    if (this.llmCalls.length > MEMORY_LLM_CALL_LIMIT) {
      this.llmCalls.splice(0, this.llmCalls.length - MEMORY_LLM_CALL_LIMIT);
    }
  }

  async listLLMCalls(
    filter: { taskId?: string; traceId?: string; limit?: number } = {},
  ): Promise<LLMCallRecord[]> {
    const limit = Math.max(1, filter.limit ?? 200);
    return this.llmCalls
      .filter(call => !filter.taskId || call.taskId === filter.taskId)
      .filter(call => !filter.traceId || call.traceId === filter.traceId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-limit)
      .map(clone);
  }

  async deleteTasksBySession(sessionId: string): Promise<void> {
    const rootIds = new Set(
      [...this.tasks.values()]
        .filter(task => task.sessionId === sessionId)
        .map(task => task.rootId),
    );
    for (const task of [...this.tasks.values()]) {
      if (task.sessionId === sessionId || rootIds.has(task.rootId)) {
        this.tasks.delete(task.id);
        this.events.delete(task.id);
        for (const checkpoint of this.checkpoints.values()) {
          if (checkpoint.taskId === task.id) this.checkpoints.delete(checkpoint.id);
        }
        for (const verification of this.verifications.values()) {
          if (verification.taskId === task.id) this.verifications.delete(verification.id);
        }
        for (const processRecord of [...this.processes.values()]) {
          if (processRecord.taskId === task.id) this.processes.delete(processRecord.id);
        }
        for (const approval of [...this.approvals.values()]) {
          if (approval.taskId === task.id) this.approvals.delete(approval.id);
        }
        for (const wakeup of [...this.wakeups.values()]) {
          if (wakeup.taskId === task.id) this.wakeups.delete(wakeup.id);
        }
      }
    }
    this.spans = this.spans.filter(span => span.sessionId !== sessionId);
    this.llmCalls = this.llmCalls.filter(call => call.sessionId !== sessionId);
  }

  clear(): void {
    this.tasks.clear();
    this.events.clear();
    this.checkpoints.clear();
    this.verifications.clear();
    this.processes.clear();
    this.approvals.clear();
    this.wakeups.clear();
    this.spans = [];
    this.llmCalls = [];
    this.nextSeq = 1;
  }
}

