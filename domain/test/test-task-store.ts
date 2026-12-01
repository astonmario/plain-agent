import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { rmSync } from 'fs';
import {
  MemoryStorage,
  SQLiteStorage,
} from '../src';
import type { TaskRecord, TaskStore } from '../src/tasks';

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
    prompt: 'store test',
    status: 'queued',
    attempt: 0,
    maxAttempts: 2,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function exerciseMemoryStore(): Promise<void> {
  const storage = new MemoryStorage();
  const store = storage.getTaskStore();
  await storage.createSession('memory-session', 'Memory');
  await exerciseStore('memory', store, storage);
}

async function exerciseSQLiteStore(): Promise<void> {
  const dbPath = join(tmpdir(), `plain-agent-task-store-${randomUUID()}.db`);
  const storage = new SQLiteStorage(dbPath);
  try {
    const store = storage.getTaskStore();
    await storage.createSession('sqlite-session', 'SQLite');
    await exerciseStore('sqlite', store, storage);
  } finally {
    storage.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

async function exerciseStore(
  name: string,
  store: TaskStore,
  storage: MemoryStorage | SQLiteStorage,
): Promise<void> {
  const sessionId = `${name}-session`;
  const task = makeTask(sessionId);
  await store.createTask(task);

  const created = await store.getTask(task.id);
  assert(created?.status === 'queued', `${name}: task is persisted as queued`);
  assert((await store.listEvents(task.id)).some(event => event.type === 'task-created'),
    `${name}: task-created event is persisted`);
  assert(!(await store.transition(task.id, 'queued', 'completed')),
    `${name}: illegal queued -> completed transition is rejected`);

  const firstClaim = await store.claimTask(task.id, 'worker-a');
  assert(firstClaim?.status === 'running', `${name}: first claim enters running`);
  assert(firstClaim?.attempt === 1, `${name}: first claim increments attempt`);
  assert(firstClaim?.leaseId === 1, `${name}: first claim increments leaseId`);
  assert(await store.renewLease(task.id, 'worker-a'),
    `${name}: lease owner can renew`);
  assert(!(await store.renewLease(task.id, 'worker-a', 1, 9)),
    `${name}: mismatched leaseId cannot renew`);
  assert(!(await store.finishAttempt(task.id, 'worker-b', 1, 'completed', { output: 'wrong' })),
    `${name}: a different worker cannot complete a claimed task`);
  assert(!(await store.finishAttempt(task.id, 'worker-a', 1, 'completed', { output: 'wrong' }, 9)),
    `${name}: mismatched leaseId cannot complete`);
  assert(await store.releaseLease(task.id, 'worker-a'),
    `${name}: lease owner can release`);

  await store.updateTask(task.id, {
    leaseOwner: 'dead-worker',
    leaseUntil: Date.now() - 1,
  });
  assert(await store.recoverExpiredTasks() === 1,
    `${name}: expired lease is recovered`);
  assert((await store.getTask(task.id))?.status === 'queued',
    `${name}: recovered task is queued`);

  const secondClaim = await store.claimTask(task.id, 'worker-b');
  assert(secondClaim?.attempt === 2, `${name}: recovered task can be claimed again`);
  assert(secondClaim?.leaseId === (firstClaim?.leaseId ?? 0) + 1,
    `${name}: re-claim bumps leaseId independently of attempt`);
  assert(!(await store.finishAttempt(task.id, 'worker-a', 1, 'completed', { output: 'stale' })),
    `${name}: stale attempt cannot overwrite a newer claim`);
  assert(!(await store.finishAttempt(
    task.id,
    'worker-b',
    2,
    'completed',
    { output: 'stale lease' },
    secondClaim!.leaseId! - 1,
  )), `${name}: stale leaseId cannot overwrite a newer claim`);
  assert(await store.finishAttempt(task.id, 'worker-b', 2, 'failed', { error: 'expected failure' }),
    `${name}: current owner can finish`);
  assert((await store.getTask(task.id))?.error === 'expected failure',
    `${name}: failure result is persisted`);

  const blocked = makeTask(sessionId);
  await store.createTask(blocked);
  const blockedClaim = await store.claimTask(blocked.id, 'worker-current');
  assert(blockedClaim?.attempt === 1, `${name}: blocked task is claimed`);
  assert(!(await store.blockAttempt(blocked.id, 'worker-stale', 1, 'stale')),
    `${name}: stale worker cannot block a task`);
  assert(await store.blockAttempt(blocked.id, 'worker-current', 1, 'manual review required'),
    `${name}: current worker can block a task`);
  const blockedRecord = await store.getTask(blocked.id);
  assert(blockedRecord?.status === 'blocked' && blockedRecord.leaseOwner === undefined,
    `${name}: blocking releases the lease`);

  const exhausted = makeTask(sessionId, {
    status: 'running',
    attempt: 1,
    maxAttempts: 1,
    leaseOwner: 'dead-worker',
    leaseUntil: Date.now() - 1,
  });
  await store.createTask(exhausted);
  await store.recoverExpiredTasks();
  const exhaustedRecord = await store.getTask(exhausted.id);
  assert(exhaustedRecord?.status === 'failed',
    `${name}: exhausted lease is marked failed`);

  // P3：span 落库与按 trace / task 查询
  const now = Date.now();
  await store.saveSpan({
    traceId: 'trace-store',
    spanId: 'span-1',
    taskId: task.id,
    sessionId,
    name: 'tool.call',
    start: now - 10,
    end: now,
    durationMs: 10,
    status: 'ok',
    attrs: { tool: 'bash' },
  });
  await store.saveSpan({
    traceId: 'trace-store',
    spanId: 'span-2',
    parentSpanId: 'span-1',
    taskId: task.id,
    sessionId,
    name: 'llm.call',
    start: now - 5,
    end: now,
    durationMs: 5,
    status: 'error',
  });
  const spans = await store.listSpans({ traceId: 'trace-store' });
  assert(spans.length === 2, `${name}: spans are persisted by trace`);
  assert(spans[0].spanId === 'span-1' && spans[1].parentSpanId === 'span-1',
    `${name}: spans keep parent link and are ordered by start`);
  assert(spans[1].attrs === undefined && spans[0].attrs?.tool === 'bash',
    `${name}: span attrs survive the round-trip`);
  assert((await store.listSpans({ taskId: task.id })).length === 2,
    `${name}: spans are queryable by task`);
  assert((await store.listSpans({ traceId: 'unknown-trace' })).length === 0,
    `${name}: unknown trace returns no spans`);

  const cascade = makeTask(sessionId);
  await store.createTask(cascade);
  const childSessionId = `${name}-child-session`;
  await storage.createSession(childSessionId, 'Child');
  const child = makeTask(childSessionId, {
    parentId: cascade.id,
    rootId: cascade.rootId,
  });
  await store.createTask(child);
  await storage.deleteSession(sessionId);
  assert(await store.getTask(task.id) === null,
    `${name}: deleting a session deletes tasks`);
  assert((await store.listEvents(cascade.id)).length === 0,
    `${name}: deleting a session deletes task events`);
  assert(await store.getTask(child.id) === null,
    `${name}: deleting a session deletes child tasks from the same tree`);
  assert(!(await storage.listSessions()).some(session => session.id === childSessionId),
    `${name}: deleting a session deletes child sessions from the same tree`);
  assert((await store.listSpans({ traceId: 'trace-store' })).length === 0,
    `${name}: deleting a session deletes its spans`);
}

async function main(): Promise<void> {
  await exerciseMemoryStore();
  await exerciseSQLiteStore();
  console.log('task store tests passed');
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
