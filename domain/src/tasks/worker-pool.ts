import type { TaskLease, WorkQueue } from './queue';
import type { WorkerRegistry } from './workers';

export interface WorkerPoolOptions {
  /** 本进程的 worker 身份，与租约、续租和完成校验绑定。 */
  workerId: string;
  queue: WorkQueue;
  /** 执行一个已领取的任务；抛错视为本次执行失败。 */
  execute: (lease: TaskLease) => Promise<unknown>;
  /** 并发槽位，默认 1。 */
  slots?: number;
  /** 队列空时的轮询间隔，默认 1000ms。 */
  pollIntervalMs?: number;
  /** 可选注册表：每次调度上报槽位占用，供其他进程观察。 */
  registry?: WorkerRegistry;
  /** 执行失败时是否放回队列（默认 true）；false 表示直接判定失败。 */
  retryOnError?: boolean;
  /** 调度过程中的异常出口，缺省静默丢弃以免打断轮询。 */
  onError?: (error: unknown) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 调度循环：按槽位从队列领取任务并执行。
 *
 * 与 TaskOrchestrator 的分工：池只负责「领到哪几个任务」，执行、续租、
 * checkpoint 与状态收尾仍在 orchestrator 内完成（execute 收到的是已领取的租约）。
 */
export class WorkerPool {
  /** taskId -> 执行 Promise；size 就是当前占用的槽位。 */
  private readonly active = new Map<string, Promise<void>>();
  private readonly maxSlots: number;
  private readonly pollIntervalMs: number;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  private stopped = false;

  constructor(private readonly options: WorkerPoolOptions) {
    this.maxSlots = Math.max(1, options.slots ?? 1);
    this.pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 1_000);
  }

  /** 启动后台轮询；重复调用无副作用。 */
  start(): void {
    if (this.timer || this.stopped) return;
    this.schedule(0);
  }

  /** 停止领取新任务，并等待已领取的任务收尾。 */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await Promise.allSettled([...this.active.values()]);
  }

  activeCount(): number {
    return this.active.size;
  }

  /** 槽位上限；注册表上报与外部观测用。 */
  get slots(): number {
    return this.maxSlots;
  }

  /**
   * 单轮调度：有空槽位就继续领取，直到队列空或槽位用尽。
   * 返回本轮新领取的任务数；并发调用只有第一次生效。
   */
  async tick(): Promise<number> {
    if (this.stopped || this.ticking) return 0;
    this.ticking = true;
    let claimed = 0;
    try {
      while (!this.stopped && this.active.size < this.maxSlots) {
        const lease = await this.options.queue.claim(this.options.workerId);
        if (!lease) break;
        claimed++;
        this.dispatch(lease);
      }
    } finally {
      this.ticking = false;
      await this.reportHeartbeat();
    }
    return claimed;
  }

  private dispatch(lease: TaskLease): void {
    const execution = (async () => {
      try {
        await this.options.execute(lease);
      } catch (error) {
        await this.options.queue.nack(lease, errorMessage(error), {
          retry: this.options.retryOnError !== false,
        });
      } finally {
        this.active.delete(lease.taskId);
      }
    })();
    this.active.set(lease.taskId, execution);
  }

  private async reportHeartbeat(): Promise<void> {
    const registry = this.options.registry;
    if (!registry) return;
    await registry.heartbeat(this.options.workerId, { active: this.active.size, slots: this.maxSlots });
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick()
        .catch(error => this.options.onError?.(error))
        .finally(() => {
          if (this.stopped) return;
          this.schedule(this.pollIntervalMs);
        });
    }, delayMs);
  }
}
