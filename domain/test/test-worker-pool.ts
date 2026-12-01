/**
 * P2-C 回归：WorkerPool 调度循环。
 *
 * 同一套断言跑在 MemoryTaskStore 与 SQLiteTaskStore 上，确认：
 * 1. 槽位上限生效，空槽位会继续领取直到队列空；
 * 2. 并发 tick 只有一轮生效，不会超领；
 * 3. 执行抛错时任务重新排队，下一次 claim 继续推进 attempt；
 * 4. retryOnError=false 时直接判定失败；
 * 5. 注册表心跳上报槽位占用；
 * 6. 进程崩溃留下的租约过期后被池接管且只执行一次；
 * 7. stop() 等待在跑任务收尾，之后不再领取。
 */

import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { rmSync } from 'fs';
import { MemoryStorage, SQLiteStorage } from '../src';
import type { TaskRecord, TaskStore } from '../src/tasks';
import {
  TaskStoreQueue,
  WorkerPool,
  WorkerRegistry,
} from '../src/tasks';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function makeTask(sessionId: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  const id = randomUUID();
  const now = Date.now();
  return {
    id,
    rootId: id,
    sessionId,
    prompt: 'worker pool test',
    status: 'queued',
    attempt: 0,
    maxAttempts: 2,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

interface Gate {
  promise: Promise<void>;
  release: () => void;
}

function makeGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  return { promise, release };
}

async function waitIdle(pool: WorkerPool, timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now();
  while (pool.activeCount() > 0) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('pool did not become idle');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

interface Harness {
  queue: TaskStoreQueue;
  pool: WorkerPool;
  executed: string[];
  gates: Map<string, Gate>;
  failing: Set<string>;
}

function makeHarness(
  name: string,
  store: TaskStore,
  overrides: { slots?: number; retryOnError?: boolean; registry?: WorkerRegistry } = {},
): Harness {
  const queue = new TaskStoreQueue(store);
  const executed: string[] = [];
  const gates = new Map<string, Gate>();
  const failing = new Set<string>();
  const pool = new WorkerPool({
    workerId: `${name}-pool`,
    queue,
    slots: overrides.slots ?? 2,
    pollIntervalMs: 5,
    registry: overrides.registry,
    retryOnError: overrides.retryOnError,
    execute: async lease => {
      executed.push(lease.taskId);
      await gates.get(lease.taskId)?.promise;
      if (failing.delete(lease.taskId)) throw new Error('boom');
      await queue.ack(lease, { summary: 'done' });
    },
  });
  return { queue, pool, executed, gates, failing };
}

async function exercisePool(name: string, store: TaskStore): Promise<void> {
  const sessionId = `${name}-pool-session`;
  const harness = makeHarness(name, store);
  const { pool, queue, executed, gates } = harness;

  // 1. 槽位上限：一轮最多领满槽位，满槽时不再领取。
  const tasks = Array.from({ length: 5 }, () => makeTask(sessionId));
  for (const task of tasks) {
    await store.createTask(task);
    gates.set(task.id, makeGate());
  }
  assert((await pool.tick()) === 2, `${name}: tick fills the slot budget`);
  assert(pool.activeCount() === 2, `${name}: two tasks are in flight`);
  assert((await pool.tick()) === 0, `${name}: a full pool claims nothing`);

  // 2. 释放槽位后继续领取，直到队列清空。
  for (const task of tasks.slice(0, 2)) gates.get(task.id)!.release();
  await waitIdle(pool);
  assert((await pool.tick()) === 2, `${name}: freed slots claim the next batch`);
  for (const task of tasks.slice(2, 4)) gates.get(task.id)!.release();
  await waitIdle(pool);
  assert((await pool.tick()) === 1, `${name}: the last task is claimed alone`);
  gates.get(tasks[4].id)!.release();
  await waitIdle(pool);
  assert((await pool.tick()) === 0, `${name}: an empty queue claims nothing`);
  assert(executed.length === 5, `${name}: every task runs exactly once`);
  const finished = await store.listTasks({ sessionId });
  assert(
    finished.every(task => task.status === 'completed'),
    `${name}: pooled tasks are completed`,
  );

  // 3. 并发 tick 只有一轮生效。
  const contention = makeHarness(`${name}-contended`, store);
  const contended = Array.from({ length: 4 }, () => makeTask(sessionId));
  for (const task of contended) {
    await store.createTask(task);
    contention.gates.set(task.id, makeGate());
  }
  const claims = await Promise.all([
    contention.pool.tick(),
    contention.pool.tick(),
    contention.pool.tick(),
  ]);
  assert(
    claims.reduce((sum, value) => sum + value, 0) === 2,
    `${name}: concurrent ticks never exceed the slot budget`,
  );
  assert(contention.pool.activeCount() === 2, `${name}: concurrent ticks keep one batch in flight`);
  for (const gate of contention.gates.values()) gate.release();
  await waitIdle(contention.pool);
  while ((await contention.pool.tick()) > 0) {
    await waitIdle(contention.pool);
  }
  assert(
    contention.executed.length === 4,
    `${name}: concurrent ticks eventually drain the queue`,
  );
  await contention.pool.stop();

  // 4. 执行失败 → 重新排队，下一次 claim 继续递增 attempt。
  const retried = makeTask(sessionId);
  await store.createTask(retried);
  harness.failing.add(retried.id);
  assert((await pool.tick()) === 1, `${name}: failing task is claimed`);
  await waitIdle(pool);
  const requeued = await store.getTask(retried.id);
  assert(requeued?.status === 'queued', `${name}: failed execution is requeued`);
  assert(requeued?.attempt === 1, `${name}: requeue keeps the attempt count`);
  assert((await pool.tick()) === 1, `${name}: requeued task is claimed again`);
  await waitIdle(pool);
  assert(
    (await store.getTask(retried.id))?.status === 'completed',
    `${name}: retried task completes on the second attempt`,
  );
  assert(
    executed.filter(id => id === retried.id).length === 2,
    `${name}: retried task ran twice`,
  );

  // 5. retryOnError=false 时直接失败，不重新排队。
  const fatal = makeHarness(`${name}-fatal`, store, { slots: 1, retryOnError: false });
  const doomed = makeTask(sessionId);
  await store.createTask(doomed);
  fatal.failing.add(doomed.id);
  assert((await fatal.pool.tick()) === 1, `${name}: fatal task is claimed`);
  await waitIdle(fatal.pool);
  assert(
    (await store.getTask(doomed.id))?.status === 'failed',
    `${name}: retryOnError=false fails the task`,
  );
  await fatal.pool.stop();

  // 6. 注册表上报槽位占用。
  const registry = new WorkerRegistry({ store });
  await registry.register({
    workerId: `${name}-reported-pool`,
    capabilities: { os: process.platform, sandbox: 'local-process' },
    slots: 2,
  });
  const reportedExecuted: string[] = [];
  const reportedGates = new Map<string, Gate>();
  const reportedPool = new WorkerPool({
    workerId: `${name}-reported-pool`,
    queue,
    slots: 2,
    pollIntervalMs: 5,
    registry,
    execute: async lease => {
      reportedExecuted.push(lease.taskId);
      await reportedGates.get(lease.taskId)?.promise;
      await queue.ack(lease, { summary: 'done' });
    },
  });
  const watched = [makeTask(sessionId), makeTask(sessionId)];
  for (const task of watched) {
    await store.createTask(task);
    reportedGates.set(task.id, makeGate());
  }
  assert((await reportedPool.tick()) === 2, `${name}: reporting pool fills its slots`);
  assert(
    (await store.getWorker(`${name}-reported-pool`))?.active === 2,
    `${name}: heartbeat reports the active slot count`,
  );
  for (const gate of reportedGates.values()) gate.release();
  await waitIdle(reportedPool);
  await reportedPool.tick();
  assert(
    (await store.getWorker(`${name}-reported-pool`))?.active === 0,
    `${name}: heartbeat drops back to zero when idle`,
  );
  await reportedPool.stop();

  // 7. 崩溃 worker 的租约过期后由池接管，任务只执行一次。
  const crashed = makeTask(sessionId);
  await store.createTask(crashed);
  const abandoned = await queue.claim(`${name}-crashed-worker`, { taskId: crashed.id });
  assert(abandoned, `${name}: crashed worker holds a lease`);
  await store.recoverExpiredTasks(Date.now() + 60 * 60 * 1000);
  assert((await pool.tick()) === 1, `${name}: pool takes over the expired lease`);
  await waitIdle(pool);
  assert(
    (await store.getTask(crashed.id))?.status === 'completed',
    `${name}: takeover task is completed`,
  );
  assert(
    executed.filter(id => id === crashed.id).length === 1,
    `${name}: takeover runs the task exactly once`,
  );
  assert(
    !(await queue.ack(abandoned)),
    `${name}: leaked lease cannot overwrite the takeover`,
  );

  // 8. stop() 等待在跑任务收尾，之后不再领取。
  const spool = makeHarness(`${name}-stopping`, store, { slots: 1 });
  const pending = makeTask(sessionId);
  await store.createTask(pending);
  spool.gates.set(pending.id, makeGate());
  assert((await spool.pool.tick()) === 1, `${name}: stopping pool claims a task`);
  const stopping = spool.pool.stop();
  let stopped = false;
  void stopping.then(() => {
    stopped = true;
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert(!stopped, `${name}: stop waits for the in-flight task`);
  spool.gates.get(pending.id)!.release();
  await stopping;
  assert(
    (await store.getTask(pending.id))?.status === 'completed',
    `${name}: in-flight task finishes during stop`,
  );
  assert((await spool.pool.tick()) === 0, `${name}: stopped pool claims nothing`);
}

async function exerciseMemoryPool(): Promise<void> {
  const storage = new MemoryStorage();
  await storage.createSession('memory-pool-session', 'Memory');
  await exercisePool('memory', storage.getTaskStore());
}

async function exerciseSQLitePool(): Promise<void> {
  const dbPath = join(tmpdir(), `plain-agent-pool-${randomUUID()}.db`);
  const storage = new SQLiteStorage(dbPath);
  try {
    await storage.createSession('sqlite-pool-session', 'SQLite');
    await exercisePool('sqlite', storage.getTaskStore());
  } finally {
    storage.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

async function main(): Promise<void> {
  await exerciseMemoryPool();
  await exerciseSQLitePool();
  console.log('worker-pool: all assertions passed (memory + sqlite)');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
