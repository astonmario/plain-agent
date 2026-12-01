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
import { approvalExpiresAt, newApprovalId } from './approvals';
import type {
  TaskWakeupInput,
  TaskWakeupRecord,
  WakeupReason,
  WakeupStatus,
} from './wakeup';
import { newWakeupId, wakeupPriority } from './wakeup';
import type {
  WorkerHeartbeatPatch,
  WorkerRecord,
  WorkerRegistration,
} from './workers';
import type { SpanRecord } from '../runtime/trace';
import type { LLMCallRecord } from './llm-calls';

export const DEFAULT_TASK_LEASE_MS = 60_000;
const CLAIMABLE_STATUSES = ['queued', 'running'] as const;
/** Lease expiry scans verifying too, but those rows are recovered without a new attempt. */
const RECOVERABLE_STATUSES = ['queued', 'running', 'verifying'] as const;

function encode(value: unknown): string {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'null' : encoded;
}

export class SQLiteTaskStore implements TaskStore {
  /** leaseMs 可注入，便于用短租约验证接管行为。 */
  constructor(private readonly db: any, private readonly leaseMs = DEFAULT_TASK_LEASE_MS) {
    this.initTables();
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        root_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        delegation_json TEXT,
        depth INTEGER,
        lease_owner TEXT,
        lease_until INTEGER,
        lease_id INTEGER NOT NULL DEFAULT 0,
        checkpoint_id TEXT,
        result_summary TEXT,
        result_ref TEXT,
        result_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS task_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        type TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS task_checkpoints (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        iteration INTEGER NOT NULL,
        transcript_cursor INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_claimable
        ON tasks(status, lease_until, updated_at);
      -- claimNext 按 created_at 排序取最早一条，没有它退化为全表排序。
      CREATE INDEX IF NOT EXISTS idx_tasks_status_created
        ON tasks(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_session
        ON tasks(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent
        ON tasks(parent_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_task_events_task
        ON task_events(task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_task_checkpoints_task
        ON task_checkpoints(task_id, created_at);

      -- P3：trace span。故意不做外键：交互式会话的 span 没有 task_id，
      -- 清理逻辑由 deleteTasksBySession 按 session_id 兜底。
      CREATE TABLE IF NOT EXISTS spans (
        span_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        task_id TEXT,
        session_id TEXT,
        name TEXT NOT NULL,
        start INTEGER NOT NULL,
        end INTEGER,
        duration_ms INTEGER,
        status TEXT,
        attrs_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_spans_trace
        ON spans(trace_id, start);
      CREATE INDEX IF NOT EXISTS idx_spans_task
        ON spans(task_id, start);

      -- P3：LLM 调用记录（回放素材）。同样不做外键，按 session_id 显式清理。
      CREATE TABLE IF NOT EXISTS llm_calls (
        id TEXT PRIMARY KEY,
        trace_id TEXT,
        task_id TEXT,
        session_id TEXT,
        iteration INTEGER,
        model TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        messages_json TEXT NOT NULL,
        tools_json TEXT NOT NULL DEFAULT '[]',
        response_json TEXT NOT NULL,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        duration_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_llm_calls_task
        ON llm_calls(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_llm_calls_trace
        ON llm_calls(trace_id, created_at);

      CREATE TABLE IF NOT EXISTS task_verifications (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL,
        changed_files_json TEXT NOT NULL DEFAULT '[]',
        diff_hash TEXT,
        error TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS task_verification_checks (
        verification_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        command TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        output_ref TEXT,
        output_tail TEXT,
        duration_ms INTEGER,
        error TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        PRIMARY KEY (verification_id, idx),
        FOREIGN KEY (verification_id) REFERENCES task_verifications(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_task_verifications_task
        ON task_verifications(task_id, attempt, started_at);
      CREATE INDEX IF NOT EXISTS idx_task_verification_checks_status
        ON task_verification_checks(verification_id, status);

      CREATE TABLE IF NOT EXISTS task_processes (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        call_id TEXT NOT NULL,
        command TEXT NOT NULL,
        cwd TEXT NOT NULL,
        pid INTEGER,
        log_path TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        output_tail TEXT,
        error TEXT,
        fingerprint TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        last_observed_at INTEGER NOT NULL,
        consumed_at INTEGER,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_processes_call
        ON task_processes(task_id, attempt, call_id);
      CREATE INDEX IF NOT EXISTS idx_task_processes_open
        ON task_processes(status, last_observed_at);

      CREATE TABLE IF NOT EXISTS task_approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        kind TEXT NOT NULL,
        tool TEXT,
        args_json TEXT,
        questions_json TEXT,
        call_id TEXT,
        status TEXT NOT NULL,
        decided_by TEXT,
        answer_json TEXT,
        reason TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        expires_at INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_task_approvals_pending
        ON task_approvals(status, expires_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_approvals_call
        ON task_approvals(task_id, attempt, call_id)
        WHERE call_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS task_wakeups (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        source_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL,
        claimed_by TEXT,
        claimed_at INTEGER,
        consumed_at INTEGER,
        available_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_wakeups_key
        ON task_wakeups(task_id, reason, source_id, attempt);
      CREATE INDEX IF NOT EXISTS idx_task_wakeups_pending
        ON task_wakeups(status, available_at, created_at);

      CREATE TABLE IF NOT EXISTS task_workers (
        worker_id TEXT PRIMARY KEY,
        capabilities_json TEXT NOT NULL,
        slots INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_workers_heartbeat
        ON task_workers(heartbeat_at);
    `);
    this.ensureColumn('delegation_json', 'TEXT');
    this.ensureColumn('depth', 'INTEGER');
    this.ensureColumn('verification_json', 'TEXT');
    // 旧库补列：已有任务从 lease_id=0 开始，下一次领取自然递增。
    this.ensureColumn('lease_id', 'INTEGER NOT NULL DEFAULT 0');
  }

  private ensureColumn(column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(tasks)`).all() as Array<{ name: string }>;
    if (!columns.some(entry => entry.name === column)) {
      this.db.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${definition}`);
    }
  }

  async createTask(task: TaskRecord): Promise<void> {
    this.db.prepare(`
      INSERT INTO tasks (
        id, parent_id, root_id, session_id, prompt, status,
        attempt, max_attempts, delegation_json, depth, lease_owner, lease_until, lease_id,
        checkpoint_id, verification_json, result_summary, result_ref, result_json,
        error, created_at, started_at, finished_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id,
      task.parentId ?? null,
      task.rootId,
      task.sessionId,
      task.prompt,
      task.status,
      task.attempt,
      task.maxAttempts,
      task.delegation === undefined ? null : encode(task.delegation),
      task.depth ?? null,
      task.leaseOwner ?? null,
      task.leaseUntil ?? null,
      task.leaseId ?? 0,
      task.checkpointId ?? null,
      task.verification === undefined ? null : encode(task.verification),
      task.resultSummary ?? null,
      task.resultRef ?? null,
      task.result === undefined ? null : encode(task.result),
      task.error ?? null,
      task.createdAt,
      task.startedAt ?? null,
      task.finishedAt ?? null,
      task.updatedAt,
    );
    await this.appendEvent(task.id, 'task-created', { status: task.status });
  }

  async saveTask(task: TaskRecord): Promise<void> {
    const existing = await this.getTask(task.id);
    if (!existing) {
      await this.createTask(task);
      return;
    }
    await this.updateTask(task.id, task);
  }

  async getTask(taskId: string): Promise<TaskRecord | null> {
    const row = this.db.prepare(`
      SELECT * FROM tasks WHERE id = ?
    `).get(taskId) as any;
    return row ? this.fromRow(row) : null;
  }

  async listTasks(filter: {
    sessionId?: string;
    rootId?: string;
    parentId?: string;
    status?: TaskStatus | TaskStatus[];
  } = {}): Promise<TaskRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.sessionId) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.rootId) {
      where.push('root_id = ?');
      params.push(filter.rootId);
    }
    if (filter.parentId !== undefined) {
      where.push('parent_id = ?');
      params.push(filter.parentId);
    }
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const rows = this.db.prepare(`
      SELECT * FROM tasks
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at ASC
    `).all(...params) as any[];
    return rows.map(row => this.fromRow(row));
  }

  async updateTask(taskId: string, patch: Partial<TaskRecord>): Promise<boolean> {
    const columns: Array<[string, unknown]> = [];
    const add = (column: string, value: unknown) => columns.push([column, value]);
    if ('parentId' in patch) add('parent_id', patch.parentId ?? null);
    if ('rootId' in patch) add('root_id', patch.rootId);
    if ('sessionId' in patch) add('session_id', patch.sessionId);
    if ('prompt' in patch) add('prompt', patch.prompt);
    if ('status' in patch) add('status', patch.status);
    if ('attempt' in patch) add('attempt', patch.attempt);
    if ('maxAttempts' in patch) add('max_attempts', patch.maxAttempts);
    if ('delegation' in patch) {
      add('delegation_json', patch.delegation === undefined ? null : encode(patch.delegation));
    }
    if ('depth' in patch) add('depth', patch.depth ?? null);
    if ('leaseOwner' in patch) add('lease_owner', patch.leaseOwner ?? null);
    if ('leaseUntil' in patch) add('lease_until', patch.leaseUntil ?? null);
    if ('leaseId' in patch) add('lease_id', patch.leaseId ?? 0);
    if ('checkpointId' in patch) add('checkpoint_id', patch.checkpointId ?? null);
    if ('verification' in patch) {
      add('verification_json', patch.verification === undefined ? null : encode(patch.verification));
    }
    if ('resultSummary' in patch) add('result_summary', patch.resultSummary ?? null);
    if ('resultRef' in patch) add('result_ref', patch.resultRef ?? null);
    if ('result' in patch) add('result_json', patch.result === undefined ? null : encode(patch.result));
    if ('error' in patch) add('error', patch.error ?? null);
    if ('createdAt' in patch) add('created_at', patch.createdAt);
    if ('startedAt' in patch) add('started_at', patch.startedAt ?? null);
    if ('finishedAt' in patch) add('finished_at', patch.finishedAt ?? null);
    if (columns.length === 0) return Boolean(await this.getTask(taskId));

    add('updated_at', Date.now());
    const set = columns.map(([column]) => `${column} = ?`).join(', ');
    const result = this.db.prepare(`
      UPDATE tasks SET ${set} WHERE id = ?
    `).run(...columns.map(([, value]) => value), taskId) as any;
    return Number(result?.changes ?? 0) > 0;
  }

  async transition(
    taskId: string,
    from: TaskStatus,
    to: TaskStatus,
    patch: Partial<TaskRecord> = {},
  ): Promise<boolean> {
    if (!canTransition(from, to)) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = await this.getTask(taskId);
      if (!current || current.status !== from) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const changed = await this.updateTask(taskId, { ...patch, status: to });
      if (!changed) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, 'status-changed', { from, to }, Date.now());
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async finishAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    status: TaskTerminalStatus,
    result?: unknown,
    leaseId?: number,
  ): Promise<boolean> {
    return this.updateAttemptStatus(taskId, workerId, attempt, status, result, ['running'], leaseId);
  }

  async blockAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    error?: string,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const lease = this.leaseGuard(leaseId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare(`
        UPDATE tasks
        SET status = 'blocked',
            error = COALESCE(?, error),
            lease_owner = NULL,
            lease_until = NULL,
            updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND lease_owner = ?
          AND attempt = ?
          AND lease_until > ?
          ${lease.clause}
      `).run(error ?? null, now, taskId, workerId, attempt, now, ...lease.params) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, 'status-changed', {
        from: 'running',
        to: 'blocked',
      }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async retryAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    error: string,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const lease = this.leaseGuard(leaseId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(`
        UPDATE tasks
        SET status = 'queued',
            error = ?,
            lease_owner = NULL,
            lease_until = NULL,
            updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND lease_owner = ?
          AND attempt = ?
          AND lease_until > ?
          AND attempt < max_attempts
          ${lease.clause}
      `).run(error, now, taskId, workerId, attempt, now, ...lease.params) as any;
      if (Number(result?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, 'status-changed', { from: 'running', to: 'queued' }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async releaseAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    reason = 'released',
    leaseId?: number,
  ): Promise<boolean> {
    if (!canTransition('running', 'queued')) return false;
    const now = Date.now();
    const lease = this.leaseGuard(leaseId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(`
        UPDATE tasks
        SET status = 'queued',
            lease_owner = NULL,
            lease_until = NULL,
            updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND lease_owner = ?
          AND attempt = ?
          AND lease_until > ?
          ${lease.clause}
      `).run(now, taskId, workerId, attempt, now, ...lease.params) as any;
      if (Number(result?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, 'task-released', { workerId, attempt, reason }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async cancelAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    result?: unknown,
    leaseId?: number,
  ): Promise<boolean> {
    return this.updateAttemptStatus(
      taskId,
      workerId,
      attempt,
      'cancelled',
      result,
      ['running', 'verifying'],
      leaseId,
    );
  }

  private async updateAttemptStatus(
    taskId: string,
    workerId: string,
    attempt: number,
    status: TaskTerminalStatus,
    result?: unknown,
    allowedFrom: TaskStatus[] = ['running'],
    leaseId?: number,
  ): Promise<boolean> {
    if (!allowedFrom.some(from => canTransition(from, status))) return false;

    const now = Date.now();
    const columns = ['status = ?', 'lease_owner = NULL', 'lease_until = NULL', 'finished_at = ?', 'updated_at = ?'];
    const values: unknown[] = [status, now, now];
    if (result !== undefined) {
      columns.push('result_json = ?');
      values.push(encode(result));
    }
    const resultFields = summarizeResult(result);
    if (resultFields.resultSummary !== undefined) {
      columns.push('result_summary = ?');
      values.push(resultFields.resultSummary);
    }
    if (resultFields.error !== undefined) {
      columns.push('error = ?');
      values.push(resultFields.error);
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare(`
        SELECT status, verification_json FROM tasks WHERE id = ?
      `).get(taskId) as any | undefined;
      if (!current) {
        this.db.exec('ROLLBACK');
        return false;
      }
      // Completion guard: tasks that opted into required verification can only
      // be completed by a passed verification for the same attempt.
      if (status === 'completed' && current.verification_json) {
        const policy = JSON.parse(current.verification_json) as { mode?: string };
        if (policy.mode === 'required') {
          const passed = this.db.prepare(`
            SELECT 1 FROM task_verifications
            WHERE task_id = ? AND attempt = ? AND status = 'passed'
            LIMIT 1
          `).get(taskId, attempt);
          if (!passed) {
            this.insertEvent(taskId, 'completion-rejected', {
              reason: 'verification-required-but-not-passed',
              attempt,
            }, now);
            this.db.exec('COMMIT');
            return false;
          }
        }
      }

      const fromClause = allowedFrom.map(() => '?').join(', ');
      const lease = this.leaseGuard(leaseId);
      const changed = this.db.prepare(`
        UPDATE tasks
        SET ${columns.join(', ')}
        WHERE id = ?
          AND status IN (${fromClause})
          AND lease_owner = ?
          AND attempt = ?
          AND lease_until > ?
          ${lease.clause}
      `).run(
        ...values,
        taskId,
        ...allowedFrom,
        workerId,
        attempt,
        now,
        ...lease.params,
      ) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, 'status-changed', {
        from: current.status,
        to: status,
      }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * 可选的 lease_id 守卫：调用方带 leaseId 时要求库里的租约代次完全一致。
   * 不带参数时退化为 attempt + owner 校验，兼容尚未改造成租约对象的调用方。
   */
  private leaseGuard(
    leaseId: number | undefined,
    column = 'lease_id',
  ): { clause: string; params: number[] } {
    return leaseId === undefined
      ? { clause: '', params: [] }
      : { clause: `AND ${column} = ?`, params: [leaseId] };
  }

  async updateTaskStatus(taskId: string, status: TaskStatus, result?: unknown): Promise<boolean> {
    const current = await this.getTask(taskId);
    if (!current) return false;
    const normalized = normalizeTaskStatus(status);
    if (!canTransition(current.status, normalized)) return false;

    const patch: Partial<TaskRecord> = { status: normalized };
    if (result !== undefined) patch.result = result;
    if (typeof result === 'object' && result !== null) {
      const value = result as Record<string, unknown>;
      if (typeof value.summary === 'string') patch.resultSummary = value.summary;
      if (typeof value.output === 'string' && !patch.resultSummary) {
        patch.resultSummary = value.output.slice(0, 500);
      }
      if (typeof value.error === 'string') patch.error = value.error;
    }
    if (['completed', 'failed', 'cancelled'].includes(normalized)) {
      patch.finishedAt = Date.now();
      patch.leaseOwner = undefined;
      patch.leaseUntil = undefined;
    }
    return this.transition(taskId, current.status, normalized, patch);
  }

  async claimNext(workerId: string): Promise<TaskRecord | null> {
    const row = this.db.prepare(`
      SELECT * FROM tasks
      WHERE status = 'queued'
         OR (
           status IN (${CLAIMABLE_STATUSES.map(() => '?').join(', ')})
           AND lease_until IS NOT NULL
           AND lease_until <= ?
         )
      ORDER BY created_at ASC
      LIMIT 1
    `).get(...CLAIMABLE_STATUSES, Date.now()) as any;
    return row ? this.claimRow(row.id, workerId) : null;
  }

  async claimTask(taskId: string, workerId: string): Promise<TaskRecord | null> {
    return this.claimRow(taskId, workerId);
  }

  private async claimRow(taskId: string, workerId: string): Promise<TaskRecord | null> {
    const now = Date.now();
    const leaseUntil = now + this.leaseMs;
    // IMMEDIATE 事务串行化竞争中的 claim，确保只有一个 worker 能递增 attempt 并取得租约。
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`
        SELECT * FROM tasks WHERE id = ?
      `).get(taskId) as any;
      if (!row) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const expired = row.lease_until !== null && row.lease_until <= now;
      const claimable = row.status === 'queued' ||
        (CLAIMABLE_STATUSES.includes(row.status) && expired);
      if (!claimable) {
        this.db.exec('ROLLBACK');
        return null;
      }
      if (row.attempt >= row.max_attempts) {
        this.db.prepare(`
          UPDATE tasks
          SET status = 'failed',
              error = COALESCE(error, ?),
              lease_owner = NULL,
              lease_until = NULL,
              finished_at = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          `Task exceeded maximum attempts (${row.max_attempts})`,
          now,
          now,
          taskId,
        );
        this.db.prepare(`
          INSERT INTO task_events (task_id, type, data, created_at)
          VALUES (?, 'task-failed', ?, ?)
        `).run(taskId, encode({
          reason: 'max-attempts-exceeded',
          attempt: row.attempt,
        }), now);
        this.db.exec('COMMIT');
        return null;
      }

      const result = this.db.prepare(`
        UPDATE tasks
        SET status = 'running',
            attempt = attempt + 1,
            lease_id = lease_id + 1,
            lease_owner = ?,
            lease_until = ?,
            started_at = COALESCE(started_at, ?),
            updated_at = ?
        WHERE id = ?
      `).run(workerId, leaseUntil, now, now, taskId) as any;
      if (Number(result?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.db.prepare(`
        INSERT INTO task_events (task_id, type, data, created_at)
        VALUES (?, 'task-claimed', ?, ?)
      `).run(taskId, encode({ workerId, attempt: row.attempt + 1, leaseId: (row.lease_id ?? 0) + 1 }), now);
      this.db.exec('COMMIT');
      return this.getTask(taskId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async renewLease(
    taskId: string,
    workerId: string,
    attempt?: number,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const attemptClause = attempt === undefined ? '' : 'AND attempt = ?';
    const lease = this.leaseGuard(leaseId);
    const params: unknown[] = [now + this.leaseMs, now, taskId, workerId];
    if (attempt !== undefined) params.push(attempt);
    params.push(now, ...lease.params);
    const result = this.db.prepare(`
      UPDATE tasks
      SET lease_until = ?, updated_at = ?
      WHERE id = ? AND lease_owner = ? AND status IN ('running', 'verifying')
        ${attemptClause}
        AND lease_until > ?
        ${lease.clause}
    `).run(...params) as any;
    return Number(result?.changes ?? 0) === 1;
  }

  async releaseLease(
    taskId: string,
    workerId: string,
    attempt?: number,
    leaseId?: number,
  ): Promise<boolean> {
    const attemptClause = attempt === undefined ? '' : 'AND attempt = ?';
    const lease = this.leaseGuard(leaseId);
    const params: unknown[] = [Date.now(), taskId, workerId];
    if (attempt !== undefined) params.push(attempt);
    params.push(...lease.params);
    const result = this.db.prepare(`
      UPDATE tasks
      SET lease_owner = NULL, lease_until = NULL, updated_at = ?
      WHERE id = ? AND lease_owner = ? ${attemptClause} ${lease.clause}
    `).run(...params) as any;
    return Number(result?.changes ?? 0) === 1;
  }

  /**
   * running -> waiting_process。释放租约，保留 attempt / checkpoint，
   * 让任务可以安全等待外部进程，而不是占着 lease 空转。
   */
  async parkAttempt(
    taskId: string,
    workerId: string,
    attempt: number,
    reason: string,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const lease = this.leaseGuard(leaseId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare(`
        UPDATE tasks
        SET status = 'waiting_process',
            lease_owner = NULL,
            lease_until = NULL,
            updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND lease_owner = ?
          AND attempt = ?
          AND lease_until > ?
          ${lease.clause}
      `).run(now, taskId, workerId, attempt, now, ...lease.params) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, 'status-changed', {
        from: 'running',
        to: 'waiting_process',
      }, now);
      this.insertEvent(taskId, 'task-waiting-process', { attempt, reason }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * waiting_process -> running：唤醒时接管租约，attempt 不变。
   * 只有在该任务没有 open 进程时才成功，并把已 settle 的进程结果标记为已回注。
   */
  async wakeProcessWait(taskId: string, workerId: string): Promise<ProcessWakeResult | null> {
    const now = Date.now();
    const leaseUntil = now + this.leaseMs;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task = await this.getTask(taskId);
      if (!task || task.status !== 'waiting_process') {
        this.db.exec('ROLLBACK');
        return null;
      }
      if (task.leaseUntil !== undefined && task.leaseUntil > now) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const open = this.db.prepare(`
        SELECT COUNT(1) AS count FROM task_processes
        WHERE task_id = ? AND status IN ('starting', 'running')
      `).get(taskId) as any;
      if (Number(open?.count ?? 0) > 0) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const rows = this.db.prepare(`
        SELECT * FROM task_processes
        WHERE task_id = ? AND consumed_at IS NULL
        ORDER BY started_at ASC
      `).all(taskId) as any[];

      const changed = this.db.prepare(`
        UPDATE tasks
        SET status = 'running', lease_id = lease_id + 1,
            lease_owner = ?, lease_until = ?, updated_at = ?
        WHERE id = ? AND status = 'waiting_process'
      `).run(workerId, leaseUntil, now, taskId) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.db.prepare(`
        UPDATE task_processes SET consumed_at = ?
        WHERE task_id = ? AND consumed_at IS NULL
      `).run(now, taskId);

      this.insertEvent(taskId, 'status-changed', {
        from: 'waiting_process',
        to: 'running',
      }, now);
      this.insertEvent(taskId, 'task-woken', {
        attempt: task.attempt,
        reason: 'process-completed',
        processes: rows.map(row => ({
          callId: row.call_id,
          status: row.status,
          exitCode: row.exit_code ?? null,
        })),
      }, now);
      this.db.exec('COMMIT');

      const updated = await this.getTask(taskId);
      if (!updated) return null;
      return {
        task: updated,
        records: rows.map(row => this.processFromRow({ ...row, consumed_at: now })),
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async createProcess(intent: TaskProcessIntent): Promise<TaskProcessRecord> {
    const now = Date.now();
    const id = intent.id ?? randomUUID();
    const fingerprint = processFingerprint(intent.command, intent.cwd);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO task_processes (
          id, task_id, attempt, call_id, command, cwd, pid, log_path,
          status, fingerprint, started_at, last_observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?, ?)
        ON CONFLICT(task_id, attempt, call_id) DO NOTHING
      `).run(
        id,
        intent.taskId,
        intent.attempt,
        intent.callId,
        intent.command,
        intent.cwd,
        intent.pid ?? null,
        intent.logPath ?? null,
        fingerprint,
        intent.startedAt ?? now,
        now,
      );
      const row = this.db.prepare(`
        SELECT * FROM task_processes
        WHERE task_id = ? AND attempt = ? AND call_id = ?
      `).get(intent.taskId, intent.attempt, intent.callId) as any;
      // 只有真正新建时写事件；重复调用（重启重放）不再产生第二条意图事件。
      if (row && row.id === id) {
        this.insertEvent(intent.taskId, 'process-intent', {
          processId: row.id,
          callId: intent.callId,
          attempt: intent.attempt,
          command: intent.command,
        }, now);
      }
      this.db.exec('COMMIT');
      return this.processFromRow(row);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async markProcessRunning(
    processId: string,
    pid: number | undefined,
    patch: { logPath?: string; outputTail?: string } = {},
  ): Promise<boolean> {
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE task_processes
      SET status = 'running',
          pid = COALESCE(?, pid),
          log_path = COALESCE(?, log_path),
          output_tail = COALESCE(?, output_tail),
          last_observed_at = ?
      WHERE id = ? AND status = 'starting'
    `).run(pid ?? null, patch.logPath ?? null, patch.outputTail ?? null, now, processId) as any;
    if (Number(result?.changes ?? 0) !== 1) return false;
    const record = await this.getProcess(processId);
    if (record) {
      await this.appendEvent(record.taskId, 'process-started', {
        processId,
        callId: record.callId,
        attempt: record.attempt,
        pid: record.pid ?? null,
      });
    }
    return true;
  }

  async finishProcess(processId: string, outcome: SettleProcessInput): Promise<boolean> {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`
        SELECT * FROM task_processes WHERE id = ?
      `).get(processId) as any;
      if (!row || !isOpenProcessStatus(row.status as TaskProcessStatus)) {
        // 幂等：已经是终态时不覆盖既有 exit code / 输出。
        this.db.exec('ROLLBACK');
        return false;
      }
      const changed = this.db.prepare(`
        UPDATE task_processes
        SET status = ?,
            exit_code = ?,
            output_tail = COALESCE(?, output_tail),
            error = ?,
            finished_at = ?,
            last_observed_at = ?
        WHERE id = ? AND status IN ('starting', 'running')
      `).run(
        outcome.status,
        outcome.exitCode ?? null,
        outcome.outputTail ?? null,
        outcome.error ?? null,
        now,
        now,
        processId,
      ) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(row.task_id, processEventType(outcome.status), {
        processId,
        callId: row.call_id,
        attempt: row.attempt,
        exitCode: outcome.exitCode ?? null,
        error: outcome.error ?? null,
      }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async touchProcess(
    processId: string,
    patch: { outputTail?: string; pid?: number } = {},
  ): Promise<boolean> {
    const result = this.db.prepare(`
      UPDATE task_processes
      SET last_observed_at = ?,
          output_tail = COALESCE(?, output_tail),
          pid = COALESCE(?, pid)
      WHERE id = ?
    `).run(Date.now(), patch.outputTail ?? null, patch.pid ?? null, processId) as any;
    return Number(result?.changes ?? 0) === 1;
  }

  async getProcess(processId: string): Promise<TaskProcessRecord | null> {
    const row = this.db.prepare(`
      SELECT * FROM task_processes WHERE id = ?
    `).get(processId) as any;
    return row ? this.processFromRow(row) : null;
  }

  async getProcessByCall(
    taskId: string,
    attempt: number,
    callId: string,
  ): Promise<TaskProcessRecord | null> {
    const row = this.db.prepare(`
      SELECT * FROM task_processes
      WHERE task_id = ? AND attempt = ? AND call_id = ?
    `).get(taskId, attempt, callId) as any;
    return row ? this.processFromRow(row) : null;
  }

  async listProcesses(taskId: string): Promise<TaskProcessRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM task_processes WHERE task_id = ? ORDER BY started_at ASC
    `).all(taskId) as any[];
    return rows.map(row => this.processFromRow(row));
  }

  async listOpenProcesses(taskId?: string): Promise<TaskProcessRecord[]> {
    const rows = taskId
      ? this.db.prepare(`
          SELECT * FROM task_processes
          WHERE task_id = ? AND status IN ('starting', 'running')
          ORDER BY started_at ASC
        `).all(taskId) as any[]
      : this.db.prepare(`
          SELECT * FROM task_processes
          WHERE status IN ('starting', 'running')
          ORDER BY started_at ASC
        `).all() as any[];
    return rows.map(row => this.processFromRow(row));
  }

  async listUnconsumedProcesses(taskId: string): Promise<TaskProcessRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM task_processes
      WHERE task_id = ? AND consumed_at IS NULL AND status NOT IN ('starting', 'running')
      ORDER BY started_at ASC
    `).all(taskId) as any[];
    return rows.map(row => this.processFromRow(row));
  }

  /** running -> waiting_user：释放租约，等用户对 pending 审批做决定。 */
  async parkForUser(
    taskId: string,
    workerId: string,
    attempt: number,
    reason: string,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const lease = this.leaseGuard(leaseId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare(`
        UPDATE tasks
        SET status = 'waiting_user',
            lease_owner = NULL,
            lease_until = NULL,
            updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND lease_owner = ?
          AND attempt = ?
          AND lease_until > ?
          ${lease.clause}
      `).run(now, taskId, workerId, attempt, now, ...lease.params) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, 'status-changed', {
        from: 'running',
        to: 'waiting_user',
      }, now);
      this.insertEvent(taskId, 'task-waiting-user', { attempt, reason }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** waiting_user -> running：用户已决策，接管租约继续同一次 attempt。 */
  async wakeFromUser(taskId: string, workerId: string): Promise<TaskRecord | null> {
    const now = Date.now();
    const leaseUntil = now + this.leaseMs;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task = await this.getTask(taskId);
      if (!task || task.status !== 'waiting_user') {
        this.db.exec('ROLLBACK');
        return null;
      }
      if (task.leaseUntil !== undefined && task.leaseUntil > now) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const pending = this.db.prepare(`
        SELECT COUNT(1) AS count FROM task_approvals
        WHERE task_id = ? AND status = 'pending' AND expires_at > ?
      `).get(taskId, now) as any;
      if (Number(pending?.count ?? 0) > 0) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const changed = this.db.prepare(`
        UPDATE tasks
        SET status = 'running', lease_id = lease_id + 1,
            lease_owner = ?, lease_until = ?, updated_at = ?
        WHERE id = ? AND status = 'waiting_user'
      `).run(workerId, leaseUntil, now, taskId) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.insertEvent(taskId, 'status-changed', {
        from: 'waiting_user',
        to: 'running',
      }, now);
      this.insertEvent(taskId, 'task-woken', {
        attempt: task.attempt,
        reason: 'approval-decided',
      }, now);
      this.db.exec('COMMIT');
      return this.getTask(taskId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** running -> waiting_child：子任务还没跑完，释放租约等唤醒。 */
  async parkForChild(
    taskId: string,
    workerId: string,
    attempt: number,
    childIds: string[],
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    const lease = this.leaseGuard(leaseId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const changed = this.db.prepare(`
        UPDATE tasks
        SET status = 'waiting_child',
            lease_owner = NULL,
            lease_until = NULL,
            updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND lease_owner = ?
          AND attempt = ?
          AND lease_until > ?
          ${lease.clause}
      `).run(now, taskId, workerId, attempt, now, ...lease.params) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, 'status-changed', {
        from: 'running',
        to: 'waiting_child',
      }, now);
      this.insertEvent(taskId, 'task-waiting-child', { attempt, childIds }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** waiting_child -> running：子任务都结束后接管租约。 */
  async wakeFromChild(taskId: string, workerId: string): Promise<TaskRecord | null> {
    const now = Date.now();
    const leaseUntil = now + this.leaseMs;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task = await this.getTask(taskId);
      if (!task || task.status !== 'waiting_child') {
        this.db.exec('ROLLBACK');
        return null;
      }
      if (task.leaseUntil !== undefined && task.leaseUntil > now) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const pending = this.db.prepare(`
        SELECT COUNT(1) AS count FROM tasks
        WHERE parent_id = ? AND status IN ('queued', 'running')
      `).get(taskId) as any;
      if (Number(pending?.count ?? 0) > 0) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const changed = this.db.prepare(`
        UPDATE tasks
        SET status = 'running', lease_id = lease_id + 1,
            lease_owner = ?, lease_until = ?, updated_at = ?
        WHERE id = ? AND status = 'waiting_child'
      `).run(workerId, leaseUntil, now, taskId) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.insertEvent(taskId, 'status-changed', {
        from: 'waiting_child',
        to: 'running',
      }, now);
      this.insertEvent(taskId, 'task-woken', {
        attempt: task.attempt,
        reason: 'child-completed',
      }, now);
      this.db.exec('COMMIT');
      return this.getTask(taskId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async createApproval(request: TaskApprovalRequest): Promise<TaskApprovalRecord> {
    const now = Date.now();
    if (request.kind === 'permission' && request.callId) {
      const existing = await this.findApprovalForCall(
        request.taskId,
        request.attempt,
        request.callId,
      );
      if (existing) return existing;
    }
    const id = request.id ?? newApprovalId();
    const expiresAt = request.expiresAt ?? approvalExpiresAt(now);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO task_approvals (
          id, task_id, attempt, kind, tool, args_json, questions_json, call_id,
          status, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `).run(
        id,
        request.taskId,
        request.attempt,
        request.kind,
        request.tool ?? null,
        request.args === undefined ? null : encode(request.args),
        request.questions === undefined ? null : encode(request.questions),
        request.callId ?? null,
        now,
        expiresAt,
      );
      this.insertEvent(request.taskId, 'approval-required', {
        approvalId: id,
        attempt: request.attempt,
        kind: request.kind,
        tool: request.tool ?? null,
        callId: request.callId ?? null,
        expiresAt,
      }, now);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    const record = await this.getApproval(id);
    if (!record) throw new Error(`Approval not persisted: ${id}`);
    return record;
  }

  async getApproval(approvalId: string): Promise<TaskApprovalRecord | null> {
    const row = this.db.prepare(`
      SELECT * FROM task_approvals WHERE id = ?
    `).get(approvalId) as any;
    return row ? this.approvalFromRow(row) : null;
  }

  async listApprovals(taskId: string): Promise<TaskApprovalRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM task_approvals WHERE task_id = ? ORDER BY created_at ASC
    `).all(taskId) as any[];
    return rows.map(row => this.approvalFromRow(row));
  }

  async listPendingApprovals(taskId?: string): Promise<TaskApprovalRecord[]> {
    const now = Date.now();
    const rows = taskId
      ? this.db.prepare(`
          SELECT * FROM task_approvals
          WHERE task_id = ? AND status = 'pending' AND expires_at > ?
          ORDER BY created_at ASC
        `).all(taskId, now) as any[]
      : this.db.prepare(`
          SELECT * FROM task_approvals
          WHERE status = 'pending' AND expires_at > ?
          ORDER BY created_at ASC
        `).all(now) as any[];
    return rows.map(row => this.approvalFromRow(row));
  }

  async decideApproval(approvalId: string, decision: ApprovalDecision): Promise<boolean> {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`
        SELECT * FROM task_approvals WHERE id = ?
      `).get(approvalId) as any;
      if (!row || row.status !== 'pending' || row.expires_at <= now) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const changed = this.db.prepare(`
        UPDATE task_approvals
        SET status = ?, decided_by = ?, answer_json = ?, reason = ?, decided_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(
        decision.status,
        decision.decidedBy ?? null,
        decision.answer === undefined ? null : encode(decision.answer),
        decision.reason ?? null,
        now,
        approvalId,
      ) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(row.task_id, 'approval-decided', {
        approvalId,
        status: decision.status,
        decidedBy: decision.decidedBy ?? null,
        attempt: row.attempt,
      }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async expireApprovals(now = Date.now()): Promise<number> {
    const rows = this.db.prepare(`
      SELECT id, task_id FROM task_approvals
      WHERE status = 'pending' AND expires_at <= ?
    `).all(now) as any[];
    if (rows.length === 0) return 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        this.db.prepare(`
          UPDATE task_approvals SET status = 'expired', decided_at = ?
          WHERE id = ? AND status = 'pending'
        `).run(now, row.id);
        this.insertEvent(row.task_id, 'approval-expired', { approvalId: row.id }, now);
      }
      this.db.exec('COMMIT');
      return rows.length;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async findApprovalForCall(
    taskId: string,
    attempt: number,
    callId: string,
  ): Promise<TaskApprovalRecord | null> {
    const row = this.db.prepare(`
      SELECT * FROM task_approvals
      WHERE task_id = ? AND attempt = ? AND call_id = ?
      ORDER BY created_at DESC LIMIT 1
    `).get(taskId, attempt, callId) as any;
    return row ? this.approvalFromRow(row) : null;
  }

  async createWakeup(input: TaskWakeupInput): Promise<TaskWakeupRecord> {
    const existing = this.db.prepare(`
      SELECT * FROM task_wakeups
      WHERE task_id = ? AND reason = ? AND source_id = ? AND attempt = ?
    `).get(input.taskId, input.reason, input.sourceId, input.attempt) as any;
    if (existing) return this.wakeupFromRow(existing);

    const now = Date.now();
    const id = input.id ?? newWakeupId();
    const availableAt = input.availableAt ?? now;
    this.db.prepare(`
      INSERT INTO task_wakeups (
        id, task_id, reason, source_id, attempt, status, available_at, created_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(id, input.taskId, input.reason, input.sourceId, input.attempt, availableAt, now);
    this.insertEvent(input.taskId, 'task-wakeup-enqueued', {
      wakeupId: id,
      reason: input.reason,
      sourceId: input.sourceId,
      attempt: input.attempt,
    }, now);
    const row = this.db.prepare(`SELECT * FROM task_wakeups WHERE id = ?`).get(id) as any;
    return this.wakeupFromRow(row);
  }

  async listPendingWakeups(limit = 20): Promise<TaskWakeupRecord[]> {
    const now = Date.now();
    const rows = this.db.prepare(`
      SELECT * FROM task_wakeups
      WHERE status = 'pending' AND available_at <= ?
      ORDER BY created_at ASC
      LIMIT 200
    `).all(now) as any[];
    return rows
      .map(row => this.wakeupFromRow(row))
      .sort((a, b) => wakeupPriority(a.reason) - wakeupPriority(b.reason))
      .slice(0, Math.max(1, limit));
  }

  async claimWakeup(wakeupId: string, workerId: string): Promise<boolean> {
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE task_wakeups
      SET status = 'claimed', claimed_by = ?, claimed_at = ?
      WHERE id = ? AND status = 'pending' AND available_at <= ?
    `).run(workerId, now, wakeupId, now) as any;
    return Number(result?.changes ?? 0) === 1;
  }

  async releaseWakeup(wakeupId: string, delayMs = 1_000): Promise<boolean> {
    const now = Date.now();
    const result = this.db.prepare(`
      UPDATE task_wakeups
      SET status = 'pending', claimed_by = NULL, claimed_at = NULL, available_at = ?
      WHERE id = ? AND status = 'claimed'
    `).run(now + Math.max(0, delayMs), wakeupId) as any;
    return Number(result?.changes ?? 0) === 1;
  }

  async consumeWakeup(wakeupId: string): Promise<boolean> {
    const result = this.db.prepare(`
      UPDATE task_wakeups
      SET status = 'consumed', consumed_at = ?, claimed_by = NULL
      WHERE id = ? AND status IN ('pending', 'claimed')
    `).run(Date.now(), wakeupId) as any;
    return Number(result?.changes ?? 0) === 1;
  }

  async listWakeups(taskId: string): Promise<TaskWakeupRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM task_wakeups WHERE task_id = ? ORDER BY created_at ASC
    `).all(taskId) as any[];
    return rows.map(row => this.wakeupFromRow(row));
  }

  private wakeupFromRow(row: any): TaskWakeupRecord {
    return {
      id: row.id,
      taskId: row.task_id,
      reason: row.reason as WakeupReason,
      sourceId: row.source_id,
      attempt: row.attempt,
      status: row.status as WakeupStatus,
      claimedBy: row.claimed_by ?? undefined,
      claimedAt: row.claimed_at ?? undefined,
      consumedAt: row.consumed_at ?? undefined,
      availableAt: row.available_at,
      createdAt: row.created_at,
    };
  }

  private approvalFromRow(row: any): TaskApprovalRecord {
    return {
      id: row.id,
      taskId: row.task_id,
      attempt: row.attempt,
      kind: row.kind,
      tool: row.tool ?? undefined,
      argsJson: row.args_json ?? undefined,
      questionsJson: row.questions_json ?? undefined,
      callId: row.call_id ?? undefined,
      status: row.status,
      decidedBy: row.decided_by ?? undefined,
      answerJson: row.answer_json ?? undefined,
      reason: row.reason ?? undefined,
      createdAt: row.created_at,
      decidedAt: row.decided_at ?? undefined,
      expiresAt: row.expires_at,
    };
  }

  private processFromRow(row: any): TaskProcessRecord {
    return {
      id: row.id,
      taskId: row.task_id,
      attempt: row.attempt,
      callId: row.call_id,
      command: row.command,
      cwd: row.cwd,
      pid: row.pid ?? undefined,
      logPath: row.log_path ?? undefined,
      status: row.status as TaskProcessStatus,
      exitCode: row.exit_code ?? undefined,
      outputTail: row.output_tail ?? undefined,
      error: row.error ?? undefined,
      fingerprint: row.fingerprint,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
      lastObservedAt: row.last_observed_at,
      consumedAt: row.consumed_at ?? undefined,
    };
  }

  async recoverExpiredTasks(now = Date.now()): Promise<number> {
    const rows = this.db.prepare(`
      SELECT id, status, lease_owner, lease_until, attempt, max_attempts
      FROM tasks
      WHERE status IN (${RECOVERABLE_STATUSES.map(() => '?').join(', ')})
        AND lease_until IS NOT NULL
        AND lease_until <= ?
    `).all(...RECOVERABLE_STATUSES, now) as any[];
    let recovered = 0;
    // 回收状态变更和对应事件放在同一事务，避免重启后只完成一半恢复记录。
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        if (row.status === 'verifying') {
          // Verification is not a new attempt: keep status/attempt, only release the lease.
          const released = this.db.prepare(`
            UPDATE tasks
            SET lease_owner = NULL, lease_until = NULL, updated_at = ?
            WHERE id = ?
              AND status = 'verifying'
              AND lease_owner IS ?
              AND lease_until = ?
          `).run(now, row.id, row.lease_owner, row.lease_until) as any;
          if (Number(released?.changes ?? 0) !== 1) continue;

          this.db.prepare(`
            UPDATE task_verification_checks
            SET status = 'interrupted', finished_at = ?
            WHERE verification_id IN (
              SELECT id FROM task_verifications
              WHERE task_id = ? AND attempt = ? AND status = 'running'
            ) AND status = 'running'
          `).run(now, row.id, row.attempt);
          this.db.prepare(`
            UPDATE task_verifications
            SET status = 'interrupted'
            WHERE task_id = ? AND attempt = ? AND status = 'running'
          `).run(row.id, row.attempt);

          recovered++;
          this.insertEvent(row.id, 'lease-expired', {
            recoveredAt: now,
            nextStatus: 'verifying',
          }, now);
          this.insertEvent(row.id, 'verification-interrupted', {
            attempt: row.attempt,
          }, now);
          continue;
        }

        const exhausted = row.attempt >= row.max_attempts;
        const nextStatus = exhausted ? 'failed' : 'queued';
        const values: unknown[] = [
          nextStatus,
          ...(exhausted ? [`Task exceeded maximum attempts (${row.max_attempts})`] : []),
          ...(exhausted ? [now] : []),
          now,
          row.id,
          row.status,
          row.lease_owner,
          row.lease_until,
        ];
        const columns = [
          'status = ?',
          ...(exhausted ? ['error = COALESCE(error, ?)', 'finished_at = ?'] : []),
          'lease_owner = NULL',
          'lease_until = NULL',
          'updated_at = ?',
        ];
        const changed = this.db.prepare(`
          UPDATE tasks
          SET ${columns.join(', ')}
          WHERE id = ?
            AND status = ?
            AND lease_owner IS ?
            AND lease_until = ?
        `).run(...values) as any;
        if (Number(changed?.changes ?? 0) !== 1) continue;

        recovered++;
        this.insertEvent(row.id, 'lease-expired', {
          recoveredAt: now,
          nextStatus,
        }, now);
        if (exhausted) {
          this.insertEvent(row.id, 'task-failed', {
            reason: 'max-attempts-exceeded',
            attempt: row.attempt,
          }, now);
        }
      }
      this.db.exec('COMMIT');
      return recovered;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async listRecoverableTasks(now = Date.now()): Promise<TaskRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM tasks
      WHERE status = 'queued'
         OR (
           status = 'running'
           AND lease_until IS NOT NULL
           AND lease_until <= ?
         )
         OR (
           status = 'verifying'
           AND (lease_until IS NULL OR lease_until <= ?)
         )
      ORDER BY created_at ASC
    `).all(now, now) as any[];
    return rows.map(row => this.fromRow(row));
  }

  async listChildren(parentId: string): Promise<TaskRecord[]> {
    return this.listTasks({ parentId });
  }

  async recoverTaskTree(rootId: string, now = Date.now()): Promise<TaskRecord[]> {
    await this.recoverExpiredTasks(now);
    return this.listTasks({ rootId });
  }

  async createCheckpoint(checkpoint: TaskCheckpoint): Promise<void> {
    this.db.prepare(`
      INSERT INTO task_checkpoints (
        id, task_id, attempt, iteration, transcript_cursor,
        state_json, summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      checkpoint.id,
      checkpoint.taskId,
      checkpoint.attempt,
      checkpoint.iteration,
      checkpoint.transcriptCursor,
      encode(checkpoint.state),
      checkpoint.summary,
      checkpoint.createdAt,
    );
  }

  async getCheckpoint(checkpointId: string): Promise<TaskCheckpoint | null> {
    const row = this.db.prepare(`
      SELECT * FROM task_checkpoints WHERE id = ?
    `).get(checkpointId) as any;
    return row ? this.checkpointFromRow(row) : null;
  }

  async getLatestCheckpoint(taskId: string): Promise<TaskCheckpoint | null> {
    const row = this.db.prepare(`
      SELECT * FROM task_checkpoints
      WHERE task_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(taskId) as any;
    return row ? this.checkpointFromRow(row) : null;
  }

  async commitCheckpoint(
    taskId: string,
    checkpoint: TaskCheckpoint,
    event: { type: string; data: unknown },
    guard?: { workerId?: string; attempt?: number; leaseId?: number },
  ): Promise<boolean> {
    if (checkpoint.taskId !== taskId) return false;
    const now = Date.now();
    // checkpoint 行、任务当前指针和事件必须一起提交，恢复才不会看到相互矛盾的边界。
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as any;
      if (!task) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const leaseMismatch =
        guard?.leaseId !== undefined && (task.lease_id ?? 0) !== guard.leaseId;
      if (
        leaseMismatch ||
        (guard?.attempt !== undefined &&
          (task.attempt !== guard.attempt ||
            task.status !== 'running' ||
            (guard.workerId !== undefined && task.lease_owner !== guard.workerId) ||
            task.lease_until === null ||
            task.lease_until <= now))
      ) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare(`
        INSERT INTO task_checkpoints (
          id, task_id, attempt, iteration, transcript_cursor,
          state_json, summary, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        checkpoint.id,
        checkpoint.taskId,
        checkpoint.attempt,
        checkpoint.iteration,
        checkpoint.transcriptCursor,
        encode(checkpoint.state),
        checkpoint.summary,
        checkpoint.createdAt,
      );
      const updated = this.db.prepare(`
        UPDATE tasks
        SET checkpoint_id = ?, updated_at = ?
        WHERE id = ?
      `).run(checkpoint.id, now, taskId) as any;
      if (Number(updated?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(taskId, event.type, event.data, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as any;
      if (
        !task ||
        task.status !== 'running' ||
        task.lease_owner !== workerId ||
        task.attempt !== attempt ||
        task.lease_until === null ||
        task.lease_until <= now ||
        (leaseId !== undefined && (task.lease_id ?? 0) !== leaseId)
      ) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const existing = this.db.prepare(`
        SELECT id FROM task_verifications
        WHERE task_id = ? AND attempt = ? AND status IN ('running', 'interrupted')
        ORDER BY started_at DESC LIMIT 1
      `).get(taskId, attempt) as any;
      if (existing) {
        this.db.exec('COMMIT');
        return this.loadVerification(existing.id);
      }

      const id = randomUUID();
      this.db.prepare(`
        INSERT INTO task_verifications
          (id, task_id, attempt, status, changed_files_json, started_at)
        VALUES (?, ?, ?, 'running', '[]', ?)
      `).run(id, taskId, attempt, now);
      const insertCheck = this.db.prepare(`
        INSERT INTO task_verification_checks
          (verification_id, idx, name, kind, command, status)
        VALUES (?, ?, ?, ?, ?, 'pending')
      `);
      for (const check of checks) {
        insertCheck.run(id, check.index, check.name, check.kind, check.command ?? null);
      }
      this.db.prepare(`
        UPDATE tasks SET status = 'verifying', updated_at = ? WHERE id = ?
      `).run(now, taskId);
      this.insertEvent(taskId, 'status-changed', { from: 'running', to: 'verifying' }, now);
      this.insertEvent(taskId, 'verification-started', { verificationId: id, attempt }, now);
      this.db.exec('COMMIT');
      return this.loadVerification(id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async getVerification(verificationId: string): Promise<TaskVerificationRecord | null> {
    return this.loadVerification(verificationId);
  }

  async getLatestVerification(
    taskId: string,
    attempt?: number,
  ): Promise<TaskVerificationRecord | null> {
    const attemptClause = attempt === undefined ? '' : 'AND attempt = ?';
    const params: unknown[] = [taskId];
    if (attempt !== undefined) params.push(attempt);
    const row = this.db.prepare(`
      SELECT * FROM task_verifications
      WHERE task_id = ? ${attemptClause}
      ORDER BY started_at DESC
      LIMIT 1
    `).get(...params) as any;
    return row ? this.verificationFromRow(row) : null;
  }

  async listVerifications(taskId: string): Promise<TaskVerificationRecord[]> {
    const rows = this.db.prepare(`
      SELECT * FROM task_verifications
      WHERE task_id = ?
      ORDER BY started_at ASC
    `).all(taskId) as any[];
    return rows.map(row => this.verificationFromRow(row));
  }

  async claimVerification(
    taskId: string,
    workerId: string,
  ): Promise<{ task: TaskRecord; verification: TaskVerificationRecord } | null> {
    const now = Date.now();
    // 接管验证租约使用事务条件更新，防止两个恢复 worker 同时继续同一组检查。
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const task = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId) as any;
      const free = task && task.status === 'verifying' &&
        (task.lease_owner === null || task.lease_until === null || task.lease_until <= now);
      if (!free) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const verification = this.db.prepare(`
        SELECT * FROM task_verifications
        WHERE task_id = ? AND attempt = ?
        ORDER BY started_at DESC LIMIT 1
      `).get(taskId, task.attempt) as any;
      if (!verification) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const leaseUntil = now + this.leaseMs;
      const updated = this.db.prepare(`
        UPDATE tasks
        SET lease_id = lease_id + 1,
            lease_owner = ?, lease_until = ?, updated_at = ?
        WHERE id = ? AND status = 'verifying'
          AND (lease_owner IS NULL OR lease_until IS NULL OR lease_until <= ?)
      `).run(workerId, leaseUntil, now, taskId, now) as any;
      if (Number(updated?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.db.prepare(`
        UPDATE task_verifications SET status = 'running'
        WHERE id = ? AND status = 'interrupted'
      `).run(verification.id);
      this.insertEvent(taskId, 'verification-claimed', {
        workerId,
        verificationId: verification.id,
        attempt: task.attempt,
      }, now);
      this.db.exec('COMMIT');

      const claimedTask = await this.getTask(taskId);
      if (!claimedTask) return null;
      const claimedVerification = await this.loadVerification(verification.id);
      return claimedVerification ? { task: claimedTask, verification: claimedVerification } : null;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async startVerificationCheck(
    verificationId: string,
    index: number,
    workerId: string,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.verificationGuardRow(verificationId);
      if (!this.canDriveVerification(row, workerId, now, leaseId)) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const changed = this.db.prepare(`
        UPDATE task_verification_checks
        SET status = 'running', started_at = ?, error = NULL
        WHERE verification_id = ? AND idx = ?
          AND status IN ('pending', 'running', 'interrupted')
      `).run(now, verificationId, index) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(row.task_id, 'verification-check-started', {
        verificationId,
        index,
      }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async finishVerificationCheck(
    verificationId: string,
    index: number,
    workerId: string,
    outcome: VerificationCheckOutcome,
    leaseId?: number,
  ): Promise<boolean> {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.verificationGuardRow(verificationId);
      if (!this.canDriveVerification(row, workerId, now, leaseId)) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const changed = this.db.prepare(`
        UPDATE task_verification_checks
        SET status = ?, exit_code = ?, output_ref = ?, output_tail = ?,
            duration_ms = ?, error = ?, finished_at = ?
        WHERE verification_id = ? AND idx = ? AND status = 'running'
      `).run(
        outcome.status,
        outcome.exitCode ?? null,
        outcome.outputRef ?? null,
        outcome.outputTail ?? null,
        outcome.durationMs,
        outcome.error ?? null,
        now,
        verificationId,
        index,
      ) as any;
      if (Number(changed?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.insertEvent(row.task_id, 'verification-check-completed', {
        verificationId,
        index,
        status: outcome.status,
        exitCode: outcome.exitCode ?? null,
      }, now);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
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
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.verificationGuardRow(verificationId);
      if (
        !row ||
        row.task_status !== 'verifying' ||
        !['running', 'interrupted'].includes(row.v_status) ||
        row.attempt !== row.v_attempt ||
        row.lease_owner !== workerId ||
        row.lease_until === null ||
        row.lease_until <= now ||
        (leaseId !== undefined && (row.lease_id ?? 0) !== leaseId)
      ) {
        this.db.exec('ROLLBACK');
        return null;
      }

      if (!input.passed) {
        this.db.prepare(`
          UPDATE task_verification_checks
          SET status = 'skipped', finished_at = ?
          WHERE verification_id = ? AND status IN ('pending', 'interrupted')
        `).run(now, verificationId);
      }

      this.db.prepare(`
        UPDATE task_verifications
        SET status = ?, changed_files_json = ?, diff_hash = ?, error = ?, finished_at = ?
        WHERE id = ?
      `).run(
        input.passed ? 'passed' : 'failed',
        encode(input.changedFiles),
        input.diffHash ?? null,
        input.error ?? null,
        now,
        verificationId,
      );

      const finalStatus = input.passed ? 'completed' : 'failed';
      const columns = [
        'status = ?',
        'lease_owner = NULL',
        'lease_until = NULL',
        'finished_at = ?',
        'updated_at = ?',
      ];
      const values: unknown[] = [finalStatus, now, now];
      if (input.result !== undefined) {
        columns.push('result_json = ?');
        values.push(encode(input.result));
        const resultFields = summarizeResult(input.result);
        if (resultFields.resultSummary !== undefined) {
          columns.push('result_summary = ?');
          values.push(resultFields.resultSummary);
        }
      }
      if (input.error !== undefined) {
        columns.push('error = ?');
        values.push(input.error);
      }

      const updated = this.db.prepare(`
        UPDATE tasks
        SET ${columns.join(', ')}
        WHERE id = ? AND status = 'verifying' AND lease_owner = ? AND attempt = ?
      `).run(...values, row.task_id, workerId, row.attempt) as any;
      if (Number(updated?.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return null;
      }

      this.insertEvent(row.task_id, 'status-changed', {
        from: 'verifying',
        to: finalStatus,
      }, now);
      this.insertEvent(
        row.task_id,
        input.passed ? 'verification-completed' : 'verification-failed',
        input.passed
          ? { verificationId, changedFiles: input.changedFiles, diffHash: input.diffHash ?? null }
          : { verificationId, error: input.error ?? 'verification-failed' },
        now,
      );
      this.insertEvent(
        row.task_id,
        input.passed ? 'task-completed' : 'task-failed',
        input.passed ? { verificationId } : { verificationId, error: input.error ?? 'verification-failed' },
        now,
      );
      this.db.exec('COMMIT');
      return finalStatus;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private verificationGuardRow(verificationId: string): any | undefined {
    return this.db.prepare(`
      SELECT v.id, v.task_id, v.attempt AS v_attempt, v.status AS v_status,
             t.attempt, t.status AS task_status, t.lease_owner, t.lease_until,
             t.lease_id
      FROM task_verifications v
      JOIN tasks t ON t.id = v.task_id
      WHERE v.id = ?
    `).get(verificationId) as any | undefined;
  }

  private canDriveVerification(
    row: any | undefined,
    workerId: string,
    now: number,
    leaseId?: number,
  ): boolean {
    return Boolean(
      row &&
      row.task_status === 'verifying' &&
      row.v_status === 'running' &&
      row.attempt === row.v_attempt &&
      row.lease_owner === workerId &&
      row.lease_until !== null &&
      row.lease_until > now &&
      (leaseId === undefined || (row.lease_id ?? 0) === leaseId),
    );
  }

  private loadVerification(verificationId: string): TaskVerificationRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM task_verifications WHERE id = ?
    `).get(verificationId) as any;
    return row ? this.verificationFromRow(row) : null;
  }

  private verificationFromRow(row: any): TaskVerificationRecord {
    const checks = this.db.prepare(`
      SELECT * FROM task_verification_checks
      WHERE verification_id = ?
      ORDER BY idx ASC
    `).all(row.id) as any[];
    return {
      id: row.id,
      taskId: row.task_id,
      attempt: row.attempt,
      status: row.status as VerificationStatus,
      checks: checks.map(check => ({
        index: check.idx,
        name: check.name,
        kind: check.kind,
        command: check.command ?? undefined,
        status: check.status,
        exitCode: check.exit_code ?? undefined,
        outputRef: check.output_ref ?? undefined,
        outputTail: check.output_tail ?? undefined,
        durationMs: check.duration_ms ?? undefined,
        error: check.error ?? undefined,
        startedAt: check.started_at ?? undefined,
        finishedAt: check.finished_at ?? undefined,
      })),
      changedFiles: row.changed_files_json ? JSON.parse(row.changed_files_json) : [],
      diffHash: row.diff_hash ?? undefined,
      error: row.error ?? undefined,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? undefined,
    };
  }

  async appendEvent(taskId: string, type: string, data: unknown): Promise<TaskEventRecord> {
    const createdAt = Date.now();
    return this.insertEvent(taskId, type, data, createdAt);
  }

  private insertEvent(
    taskId: string,
    type: string,
    data: unknown,
    createdAt: number,
  ): TaskEventRecord {
    const result = this.db.prepare(`
      INSERT INTO task_events (task_id, type, data, created_at)
      VALUES (?, ?, ?, ?)
    `).run(taskId, type, encode(data), createdAt) as any;
    return {
      seq: Number(result.lastInsertRowid),
      taskId,
      type,
      data,
      createdAt,
    };
  }

  async listEvents(taskId: string, afterSeq = 0): Promise<TaskEventRecord[]> {
    const rows = this.db.prepare(`
      SELECT seq, task_id, type, data, created_at
      FROM task_events
      WHERE task_id = ? AND seq > ?
      ORDER BY seq ASC
    `).all(taskId, afterSeq) as any[];
    return rows.map(row => ({
      seq: row.seq,
      taskId: row.task_id,
      type: row.type,
      data: JSON.parse(row.data),
      createdAt: row.created_at,
    }));
  }

  async saveSpan(span: SpanRecord): Promise<void> {
    this.db.prepare(`
      INSERT OR REPLACE INTO spans
        (span_id, trace_id, parent_span_id, task_id, session_id, name, start, end, duration_ms, status, attrs_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      span.spanId,
      span.traceId,
      span.parentSpanId ?? null,
      span.taskId ?? null,
      span.sessionId ?? null,
      span.name,
      span.start,
      span.end ?? null,
      span.durationMs ?? null,
      span.status ?? null,
      span.attrs === undefined ? null : encode(span.attrs),
    );
  }

  async listSpans(
    filter: { traceId?: string; taskId?: string; limit?: number } = {},
  ): Promise<SpanRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.traceId) {
      where.push('trace_id = ?');
      params.push(filter.traceId);
    }
    if (filter.taskId) {
      where.push('task_id = ?');
      params.push(filter.taskId);
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 1000));
    // 取最近 limit 条后按时间升序返回，便于直接渲染成一条时间线
    const rows = this.db.prepare(`
      SELECT * FROM spans
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY start DESC
      LIMIT ?
    `).all(...params, limit) as any[];
    return rows.reverse().map(row => ({
      traceId: row.trace_id,
      spanId: row.span_id,
      parentSpanId: row.parent_span_id ?? undefined,
      taskId: row.task_id ?? undefined,
      sessionId: row.session_id ?? undefined,
      name: row.name,
      start: row.start,
      end: row.end ?? undefined,
      durationMs: row.duration_ms ?? undefined,
      status: row.status ?? undefined,
      attrs: row.attrs_json ? JSON.parse(row.attrs_json) : undefined,
    }));
  }

  async saveLLMCall(call: LLMCallRecord): Promise<void> {
    this.db.prepare(`
      INSERT OR REPLACE INTO llm_calls
        (id, trace_id, task_id, session_id, iteration, model, request_hash,
         messages_json, tools_json, response_json, prompt_tokens, completion_tokens,
         duration_ms, status, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      call.id,
      call.traceId ?? null,
      call.taskId ?? null,
      call.sessionId ?? null,
      call.iteration ?? null,
      call.model,
      call.requestHash,
      encode(call.messages),
      encode(call.tools),
      encode(call.response),
      call.promptTokens ?? null,
      call.completionTokens ?? null,
      call.durationMs,
      call.status,
      call.error ?? null,
      call.createdAt,
    );
  }

  async listLLMCalls(
    filter: { taskId?: string; traceId?: string; limit?: number } = {},
  ): Promise<LLMCallRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.traceId) {
      where.push('trace_id = ?');
      params.push(filter.traceId);
    }
    if (filter.taskId) {
      where.push('task_id = ?');
      params.push(filter.taskId);
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 1000));
    // 与 spans 相反：回放必须从头按发生顺序重放，所以取最早 limit 条后升序返回。
    const rows = this.db.prepare(`
      SELECT * FROM llm_calls
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?
    `).all(...params, limit) as any[];
    return rows.map(row => ({
      id: row.id,
      traceId: row.trace_id ?? undefined,
      taskId: row.task_id ?? undefined,
      sessionId: row.session_id ?? undefined,
      iteration: row.iteration ?? undefined,
      model: row.model,
      requestHash: row.request_hash,
      messages: JSON.parse(row.messages_json),
      tools: row.tools_json ? JSON.parse(row.tools_json) : [],
      response: JSON.parse(row.response_json),
      promptTokens: row.prompt_tokens ?? undefined,
      completionTokens: row.completion_tokens ?? undefined,
      durationMs: row.duration_ms,
      status: row.status,
      error: row.error ?? undefined,
      createdAt: row.created_at,
    }));
  }

  async deleteTasksBySession(sessionId: string): Promise<void> {
    // 只清理任务 transcript 的锚点；会话级锚点（task_id IS NULL）保留
    this.db.prepare(`
      DELETE FROM conversation_anchors
      WHERE task_id IN (
        SELECT id FROM tasks
        WHERE session_id = ?
           OR root_id IN (SELECT root_id FROM tasks WHERE session_id = ?)
      )
    `).run(sessionId, sessionId);
    // spans 不设外键，按会话显式清理（含该会话下所有任务的 span）
    this.db.prepare('DELETE FROM spans WHERE session_id = ?').run(sessionId);
    // llm_calls 同理：回放素材随会话删除，不参与任务级联
    this.db.prepare('DELETE FROM llm_calls WHERE session_id = ?').run(sessionId);
    // task_processes 用显式删除兜底：SQLite 的 FK 级联依赖 PRAGMA foreign_keys，
    // 不能假设连接一定打开了它。
    const rows = this.db.prepare(`
      SELECT id FROM tasks
      WHERE session_id = ?
         OR root_id IN (SELECT root_id FROM tasks WHERE session_id = ?)
    `).all(sessionId, sessionId) as any[];
    if (rows.length > 0) {
      const placeholders = rows.map(() => '?').join(', ');
      const ids = rows.map(row => row.id);
      this.db.prepare(`
        DELETE FROM task_processes WHERE task_id IN (${placeholders})
      `).run(...ids);
      this.db.prepare(`
        DELETE FROM task_wakeups WHERE task_id IN (${placeholders})
      `).run(...ids);
    }
    this.db.prepare(`
      DELETE FROM tasks
      WHERE session_id = ?
         OR root_id IN (
           SELECT root_id FROM tasks WHERE session_id = ?
         )
    `).run(sessionId, sessionId);
  }

  async registerWorker(registration: WorkerRegistration): Promise<WorkerRecord> {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO task_workers (
        worker_id, capabilities_json, slots, active, started_at, heartbeat_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(worker_id) DO UPDATE SET
        capabilities_json = excluded.capabilities_json,
        slots = excluded.slots,
        active = excluded.active,
        heartbeat_at = excluded.heartbeat_at
    `).run(
      registration.workerId,
      encode(registration.capabilities),
      registration.slots,
      registration.active,
      now,
      now,
    );
    const record = await this.getWorker(registration.workerId);
    if (!record) {
      throw new Error(`Worker registration was not persisted: ${registration.workerId}`);
    }
    return record;
  }

  async heartbeatWorker(
    workerId: string,
    patch: WorkerHeartbeatPatch = {},
  ): Promise<boolean> {
    const columns = ['heartbeat_at = ?'];
    const values: unknown[] = [Date.now()];
    if (patch.capabilities) {
      columns.push('capabilities_json = ?');
      values.push(encode(patch.capabilities));
    }
    if (patch.slots !== undefined) {
      columns.push('slots = ?');
      values.push(patch.slots);
    }
    if (patch.active !== undefined) {
      columns.push('active = ?');
      values.push(patch.active);
    }
    values.push(workerId);
    const result = this.db.prepare(`
      UPDATE task_workers SET ${columns.join(', ')} WHERE worker_id = ?
    `).run(...values) as any;
    return Number(result?.changes ?? 0) === 1;
  }

  async getWorker(workerId: string): Promise<WorkerRecord | null> {
    const row = this.db.prepare(`
      SELECT * FROM task_workers WHERE worker_id = ?
    `).get(workerId) as any;
    return row ? this.workerFromRow(row) : null;
  }

  async listWorkers(
    opts: { ttlMs?: number; now?: number } = {},
  ): Promise<WorkerRecord[]> {
    const params: unknown[] = [];
    let where = '';
    if (opts.ttlMs !== undefined) {
      where = 'WHERE heartbeat_at > ?';
      params.push((opts.now ?? Date.now()) - opts.ttlMs);
    }
    const rows = this.db.prepare(`
      SELECT * FROM task_workers
      ${where}
      ORDER BY heartbeat_at ASC, worker_id ASC
    `).all(...params) as any[];
    return rows.map(row => this.workerFromRow(row));
  }

  async pruneWorkers(ttlMs: number, now = Date.now()): Promise<number> {
    const result = this.db.prepare(`
      DELETE FROM task_workers WHERE heartbeat_at <= ?
    `).run(now - ttlMs) as any;
    return Number(result?.changes ?? 0);
  }

  private workerFromRow(row: any): WorkerRecord {
    return {
      workerId: row.worker_id,
      capabilities: JSON.parse(row.capabilities_json),
      slots: row.slots,
      active: row.active,
      startedAt: row.started_at,
      heartbeatAt: row.heartbeat_at,
    };
  }

  private fromRow(row: any): TaskRecord {
    return {
      id: row.id,
      parentId: row.parent_id ?? undefined,
      rootId: row.root_id,
      sessionId: row.session_id,
      prompt: row.prompt,
      status: row.status,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      delegation: row.delegation_json ? JSON.parse(row.delegation_json) : undefined,
      depth: row.depth ?? undefined,
      leaseOwner: row.lease_owner ?? undefined,
      leaseUntil: row.lease_until ?? undefined,
      leaseId: row.lease_id ?? 0,
      checkpointId: row.checkpoint_id ?? undefined,
      verification: row.verification_json ? JSON.parse(row.verification_json) : undefined,
      resultSummary: row.result_summary ?? undefined,
      resultRef: row.result_ref ?? undefined,
      result: row.result_json ? JSON.parse(row.result_json) : undefined,
      error: row.error ?? undefined,
      createdAt: row.created_at,
      startedAt: row.started_at ?? undefined,
      finishedAt: row.finished_at ?? undefined,
      updatedAt: row.updated_at,
    };
  }

  private checkpointFromRow(row: any): TaskCheckpoint {
    return {
      id: row.id,
      taskId: row.task_id,
      attempt: row.attempt,
      iteration: row.iteration,
      transcriptCursor: row.transcript_cursor,
      state: JSON.parse(row.state_json),
      summary: row.summary,
      createdAt: row.created_at,
    };
  }
}

function summarizeResult(result: unknown): {
  resultSummary?: string;
  error?: string;
} {
  if (typeof result !== 'object' || result === null) return {};
  const value = result as Record<string, unknown>;
  const resultSummary =
    typeof value.summary === 'string'
      ? value.summary
      : typeof value.output === 'string'
        ? value.output.slice(0, 500)
        : undefined;
  return {
    resultSummary,
    error: typeof value.error === 'string' ? value.error : undefined,
  };
}

function processEventType(status: SettleProcessInput['status']): string {
  if (status === 'completed') return 'process-completed';
  if (status === 'cancelled') return 'process-cancelled';
  if (status === 'unknown') return 'process-unknown';
  return 'process-failed';
}

