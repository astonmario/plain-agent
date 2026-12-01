/**
 * P2-A 回归：调度队列契约（TaskStoreQueue）。
 *
 * 同一套断言分别跑在 MemoryTaskStore 与 SQLiteTaskStore 上，确认：
 * 1. claim 建立 running 状态与 worker 租约，attempt 递增充当 fencing token；
 * 2. 已被持有的任务不能被第二个 worker 领取（10 worker 并发只 1 个成功）；
 * 3. renew 只接受当前 worker + 当前 attempt；
 * 4. 租约过期后任务被其他 worker 接管，旧 worker 的写入全部被拒绝；
 * 5. nack 默认重排队，retry=false 直接失败，attempt 用尽时降级为失败；
 * 6. release 归还租约后任务可立即被重新领取；
 * 7. 空队列 claim 返回 null。
 */

import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { rmSync } from 'fs';
import { MemoryStorage, SQLiteStorage } from '../src';
import type { TaskRecord, TaskStore } from '../src/tasks';
import { TaskStoreQueue } from '../src/tasks';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function makeTask(
  sessionId: string,
  overrides: Partial<TaskRecord> = {},
): TaskRecord {
  const id = randomUUID();
  const now = Date.now();
  return {
    id,
    rootId: id,
    sessionId,
    prompt: 'queue contract test',
    status: 'queued',
    attempt: 0,
    maxAttempts: 2,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/** 把租约直接推到过期，再跑一次扫描，模拟 worker 崩溃后的 TTL 超时。 */
async function expireLeases(store: TaskStore): Promise<void> {
  await store.recoverExpiredTasks(Date.now() + 60 * 60 * 1000);
}

async function exerciseQueue(name: string, store: TaskStore): Promise<void> {
  const sessionId = `${name}-queue-session`;
  const queue = new TaskStoreQueue(store);

  // 1. claim 建立租约，attempt 从 0 递增到 1，leaseId 同步递增。
  const first = makeTask(sessionId);
  await store.createTask(first);
  const lease = await queue.claim('worker-a', { taskId: first.id });
  assert(lease, `${name}: claim returns a lease`);
  assert(lease.attempt === 1, `${name}: first claim increments attempt to 1`);
  assert(lease.leaseId === 1, `${name}: first claim increments leaseId to 1`);
  assert(lease.leaseUntil > Date.now(), `${name}: lease expires in the future`);
  const running = await store.getTask(first.id);
  assert(running?.status === 'running', `${name}: claimed task becomes running`);
  assert(running?.leaseOwner === 'worker-a', `${name}: lease owner is recorded`);
  assert(
    (await store.listEvents(first.id)).some(event => event.type === 'task-claimed'),
    `${name}: task-claimed event is appended`,
  );

  // 2. 同一任务不能被第二个 worker 领取。
  assert(
    (await queue.claim('worker-b', { taskId: first.id })) === null,
    `${name}: a leased task cannot be claimed twice`,
  );

  // 3. 10 个 worker 并发 claim 同一个 queued 任务，只有 1 个成功。
  const contended = makeTask(sessionId);
  await store.createTask(contended);
  const contenders = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      queue.claim(`worker-${index}`, { taskId: contended.id }),
    ),
  );
  const winners = contenders.filter(entry => entry !== null);
  assert(winners.length === 1, `${name}: concurrent claim yields exactly one winner`);
  assert(
    (await store.getTask(contended.id))?.attempt === 1,
    `${name}: concurrent claim increments attempt once`,
  );
  await queue.nack(winners[0]!, 'cleanup', { retry: false });

  // 4. renew 只认当前 worker 与当前 attempt。
  assert(await queue.renew(lease), `${name}: current worker renews the lease`);
  assert(
    !(await queue.renew({ ...lease, workerId: 'worker-b' })),
    `${name}: foreign worker cannot renew`,
  );
  assert(
    !(await queue.renew({ ...lease, attempt: lease.attempt + 1 })),
    `${name}: stale attempt cannot renew`,
  );
  assert(
    !(await queue.renew({ ...lease, leaseId: lease.leaseId + 1 })),
    `${name}: stale leaseId cannot renew`,
  );

  // 5. ack 结束后 attempt 失效，重复 ack 被拒绝。
  assert(await queue.ack(lease, { summary: 'done' }), `${name}: owner acks the lease`);
  const completed = await store.getTask(first.id);
  assert(completed?.status === 'completed', `${name}: acked task is completed`);
  assert(completed?.leaseOwner === undefined, `${name}: ack releases the lease`);
  assert(!(await queue.ack(lease, { summary: 'again' })), `${name}: ack is not idempotent`);

  // 6. 租约过期后由其他 worker 接管，旧 worker 的写入被 fencing 拒绝。
  const crashed = makeTask(sessionId);
  await store.createTask(crashed);
  const staleLease = await queue.claim('worker-crash', { taskId: crashed.id });
  assert(staleLease, `${name}: crashed task is claimed`);
  await expireLeases(store);
  const takeover = await queue.claim('worker-takeover', { taskId: crashed.id });
  assert(takeover, `${name}: expired lease is taken over`);
  assert(takeover.attempt === 2, `${name}: takeover increments attempt`);
  assert(takeover.leaseId > staleLease.leaseId, `${name}: takeover increments leaseId`);
  assert(
    !(await queue.ack(staleLease)),
    `${name}: stale worker cannot ack after takeover`,
  );
  assert(
    !(await queue.renew(staleLease)),
    `${name}: stale worker cannot renew after takeover`,
  );
  assert(
    (await store.getTask(crashed.id))?.status === 'running',
    `${name}: takeover keeps the task running`,
  );
  assert(await queue.ack(takeover), `${name}: new owner acks the task`);
  assert(
    (await store.getTask(crashed.id))?.status === 'completed',
    `${name}: takeover completes exactly once`,
  );

  // 7. nack 默认重排队，下一次 claim 继续递增 attempt。
  const retried = makeTask(sessionId);
  await store.createTask(retried);
  const retryLease = await queue.claim('worker-d', { taskId: retried.id });
  assert(retryLease, `${name}: retried task is claimed`);
  assert(await queue.nack(retryLease, 'model error'), `${name}: nack requeues by default`);
  const requeued = await store.getTask(retried.id);
  assert(requeued?.status === 'queued', `${name}: nacked task returns to queued`);
  assert(requeued?.error === 'model error', `${name}: nack records the reason`);
  const second = await queue.claim('worker-e', { taskId: retried.id });
  assert(second?.attempt === 2, `${name}: re-claim continues the attempt sequence`);

  // 8. retry=false 直接失败。
  assert(
    await queue.nack(second!, 'fatal', { retry: false }),
    `${name}: nack without retry finishes the attempt`,
  );
  assert(
    (await store.getTask(retried.id))?.status === 'failed',
    `${name}: nack without retry fails the task`,
  );

  // 9. attempt 用尽时重排队降级为失败，任务不会卡在 running。
  const exhausted = makeTask(sessionId, { maxAttempts: 1 });
  await store.createTask(exhausted);
  const lastLease = await queue.claim('worker-f', { taskId: exhausted.id });
  assert(lastLease?.attempt === 1, `${name}: single-attempt task is claimed once`);
  assert(await queue.nack(lastLease!, 'exhausted'), `${name}: nack falls back when attempts run out`);
  assert(
    (await store.getTask(exhausted.id))?.status === 'failed',
    `${name}: exhausted task fails instead of staying running`,
  );

  // 10. release 归还租约后任务可立即被重新领取。
  const released = makeTask(sessionId);
  await store.createTask(released);
  const releasedLease = await queue.claim('worker-g', { taskId: released.id });
  assert(releasedLease, `${name}: released task is claimed`);
  assert(await queue.release(releasedLease), `${name}: release returns the lease`);
  const releasedTask = await store.getTask(released.id);
  assert(
    releasedTask?.status === 'queued',
    `${name}: released task is queued again`,
  );
  assert(
    !(await queue.release({ ...releasedLease, leaseId: releasedLease.leaseId + 1 })),
    `${name}: stale leaseId cannot release a re-claimed lease`,
  );
  assert(
    releasedTask?.error === undefined,
    `${name}: release does not pollute the error field`,
  );
  assert(
    (await store.listEvents(released.id)).some(event => event.type === 'task-released'),
    `${name}: release appends a task-released event`,
  );
  const reclaimed = await queue.claim('worker-h', { taskId: released.id });
  assert(reclaimed?.attempt === 2, `${name}: released task is claimable again`);
  await queue.ack(reclaimed);

  // 11. 空队列返回 null。
  assert((await queue.claim('worker-idle')) === null, `${name}: empty queue yields null`);
}

async function exerciseMemoryQueue(): Promise<void> {
  const storage = new MemoryStorage();
  await storage.createSession('memory-queue-session', 'Memory');
  await exerciseQueue('memory', storage.getTaskStore());
}

async function exerciseSQLiteQueue(): Promise<void> {
  const dbPath = join(tmpdir(), `plain-agent-queue-${randomUUID()}.db`);
  const storage = new SQLiteStorage(dbPath);
  try {
    await storage.createSession('sqlite-queue-session', 'SQLite');
    await exerciseQueue('sqlite', storage.getTaskStore());
  } finally {
    storage.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

async function main(): Promise<void> {
  await exerciseMemoryQueue();
  await exerciseSQLiteQueue();
  console.log('queue-contract: all assertions passed (memory + sqlite)');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
