import type { TaskStore } from './store';

/** worker 能力标签：调度侧据此判断这个 worker 能跑哪类任务。 */
export interface WorkerCapabilities {
  /** 运行平台，如 win32 / linux / darwin。 */
  os: string;
  /** 执行隔离形态：local-process / job-object / container。 */
  sandbox: string;
  /** 可用工具名。 */
  tools?: string[];
  /** 自由标签（租户、机房等）。 */
  labels?: string[];
}

export interface WorkerRecord {
  workerId: string;
  capabilities: WorkerCapabilities;
  /** 允许的并发槽位。 */
  slots: number;
  /** 当前占用的槽位。 */
  active: number;
  /** 首次注册时间；重启同名 worker 时保持不变。 */
  startedAt: number;
  /** 最近一次心跳时间；超过 TTL 视为失联。 */
  heartbeatAt: number;
}

export type WorkerRegistration = Pick<
  WorkerRecord,
  'workerId' | 'capabilities' | 'slots' | 'active'
>;

export interface WorkerHeartbeatPatch {
  active?: number;
  slots?: number;
  capabilities?: WorkerCapabilities;
}

/** 心跳 TTL；应小于任务租约时长，避免失联 worker 长期占着槽位假象。 */
export const DEFAULT_WORKER_TTL_MS = 45_000;

export function isWorkerAlive(
  record: WorkerRecord,
  now: number,
  ttlMs: number = DEFAULT_WORKER_TTL_MS,
): boolean {
  return record.heartbeatAt + ttlMs > now;
}

export interface WorkerRegistryOptions {
  store: TaskStore;
  /** 判定失联的心跳超时，默认 DEFAULT_WORKER_TTL_MS。 */
  ttlMs?: number;
  /** 可注入的时钟，便于测试。 */
  now?: () => number;
}

/**
 * 注册表的薄封装：只提供 TTL 默认值与存活判定，
 * 持久化、幂等和并发安全由 TaskStore 实现（memory / sqlite 各一份）。
 */
export class WorkerRegistry {
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly options: WorkerRegistryOptions) {
    this.ttlMs = options.ttlMs ?? DEFAULT_WORKER_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  register(
    registration: Omit<WorkerRegistration, 'active'> & { active?: number },
  ): Promise<WorkerRecord> {
    return this.options.store.registerWorker({
      ...registration,
      active: registration.active ?? 0,
    });
  }

  heartbeat(workerId: string, patch: WorkerHeartbeatPatch = {}): Promise<boolean> {
    return this.options.store.heartbeatWorker(workerId, patch);
  }

  listAlive(): Promise<WorkerRecord[]> {
    return this.options.store.listWorkers({ ttlMs: this.ttlMs, now: this.now() });
  }

  prune(): Promise<number> {
    return this.options.store.pruneWorkers(this.ttlMs, this.now());
  }
}
