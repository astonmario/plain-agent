/**
 * 后台任务结果服务
 *
 * 把「JobRegistry 只负责进程」和「Agent 负责会话」之间缺失的一层补上：
 * - 任务完成 → 落 jobs 表
 * - 结果进内存队列 → 下次 submit 拼成 prompt 前缀
 * - 重启后从 jobs 表补队列
 *
 * bash / job_output 仍然只依赖 JobRegistry；Agent 只依赖本服务。
 */

import type { AgentEvent, PersistedJob, SessionStorage } from '../types';
import type { BashJob } from '../tools/jobs';
import { JobRegistry } from '../tools/jobs';

/** 单条任务结果注入上限（字符） */
export const JOB_INJECT_MAX_PER_JOB = 2_000;
/** 一次注入的总上限（字符） */
export const JOB_INJECT_MAX_TOTAL = 8_000;

export interface PendingJobResult {
  id: string;
  output: string;
  exitCode: number | null;
}

export interface BackgroundJobServiceOptions {
  sessionId: string;
  storage?: SessionStorage | null;
  registry?: JobRegistry;
  emitEvent?: (event: AgentEvent) => void;
}

export class BackgroundJobService {
  /** 工具层（bash / job_output / job_kill）使用的注册表 */
  readonly registry: JobRegistry;

  private readonly sessionId: string;
  private readonly storage?: SessionStorage | null;
  private readonly emitEvent?: (event: AgentEvent) => void;
  private pending: PendingJobResult[] = [];
  private unsubscribe?: () => void;

  constructor(options: BackgroundJobServiceOptions) {
    this.sessionId = options.sessionId;
    this.storage = options.storage ?? null;
    this.emitEvent = options.emitEvent;
    this.registry = options.registry ?? new JobRegistry();
    this.unsubscribe = this.registry.onDone((job) => this.handleDone(job));
  }

  /**
   * job 完成：先落盘（结果保存不依赖模型是否读取），再进内存队列待 submit 注入。
   */
  private handleDone(job: BashJob): void {
    // 先尽力持久化完整结果，再缓存待注入摘要；Agent 不必在后台进程结束时仍处于运行状态。
    if (this.storage?.saveJob) {
      const record: PersistedJob = {
        id: job.id,
        command: job.command,
        intent: job.intent,
        status: job.exitCode === -1 ? 'error' : 'done',
        exitCode: job.exitCode,
        output: job.output,
        truncated: job.truncated,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
      };
      this.storage.saveJob(this.sessionId, record).catch((error) => {
        console.error('Failed to persist job result:', error);
      });
    }

    this.pending.push({
      id: job.id,
      output: this.formatJobResult(job.id, job.command, job.output, job.exitCode),
      exitCode: job.exitCode,
    });
  }

  private formatJobResult(
    id: string,
    command: string,
    output: string,
    exitCode: number | null,
  ): string {
    const status = exitCode === 0
      ? '成功'
      : exitCode === -1
        ? '启动失败'
        : `失败（exit code ${exitCode}）`;
    return `[后台任务完成] job_id=${id} ${status}\n命令：${command}\n输出：\n${output || '（无输出）'}`;
  }

  /** 取走全部未消化的结果；取后即清。 */
  takePending(): PendingJobResult[] {
    const pending = this.pending;
    this.pending = [];
    return pending;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * 把待注入的后台结果拼到任务前面。
   * 没有 pending 时原样返回 task。
   */
  drainPromptPrefix(task: string): string {
    const pending = this.takePending();
    if (pending.length === 0) return task;

    const parts: string[] = [];
    let total = 0;
    for (let i = 0; i < pending.length; i++) {
      const item = pending[i];
      let body = item.output;

      // 第一层：单任务截断
      if (body.length > JOB_INJECT_MAX_PER_JOB) {
        body = body.slice(0, JOB_INJECT_MAX_PER_JOB)
          + `\n…（输出过长已截断，用 job_output 工具查看 job_id=${item.id} 的完整输出）`;
      }

      // 第二层：注入总量限制，超出的降级为一行指针
      if (total + body.length > JOB_INJECT_MAX_TOTAL && parts.length > 0) {
        parts.push(
          `[后台任务结果还有 ${pending.length - i} 条未展开（超出注入预算），用 job_output 工具按需查看]`,
        );
        break;
      }

      total += body.length;
      parts.push(body);
    }

    // 第三层：进入 prompt 即视为已投递；未展开的也标记（prompt 里已给指针）
    this.markConsumed(pending.map((item) => item.id));

    return `${parts.join('\n\n')}\n\n用户新任务：${task}`;
  }

  /**
   * 重启后把 jobs 表里 consumed_at IS NULL 的结果补进队列。
   * 幂等：重复调用不会重复入队。
   */
  async recoverPending(): Promise<number> {
    if (!this.storage?.loadPendingJobs) return 0;

    try {
      const pendingJobs = await this.storage.loadPendingJobs(this.sessionId);
      const known = new Set(this.pending.map((item) => item.id));
      let recovered = 0;

      for (const job of pendingJobs) {
        if (known.has(job.id)) continue;
        this.pending.push({
          id: job.id,
          output: this.formatJobResult(job.id, job.command, job.output, job.exitCode),
          exitCode: job.exitCode,
        });
        recovered++;
      }

      if (recovered > 0) {
        this.emitEvent?.({
          type: 'thinking',
          content: `检测到 ${recovered} 个重启前完成的后台任务结果，将在下次任务时回注`,
          timestamp: Date.now(),
        });
      }

      return recovered;
    } catch (error) {
      console.error('Failed to load pending jobs:', error);
      return 0;
    }
  }

  private markConsumed(jobIds: string[]): void {
    if (!this.storage?.markJobConsumed) return;
    for (const jobId of jobIds) {
      this.storage.markJobConsumed(this.sessionId, jobId).catch((error) => {
        console.error('Failed to mark job consumed:', error);
      });
    }
  }

  setKillOnExit(enable: boolean): void {
    this.registry.setKillOnExit(enable);
  }

  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.registry.killAll();
    this.pending = [];
  }
}
