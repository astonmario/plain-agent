/**
 * P2 验收：压测吞吐与延迟。
 *
 * 1. 1000 个短任务、4 个 worker 共享同一个队列（memory store，测调度层）；
 * 2. 200 个短任务跑在 SQLite 上（真实写事务，验证不会重复执行）；
 * 3. 断言：全部完成、每个任务只执行一次、吞吐与 P95 达标。
 */

import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { rmSync } from 'fs';
import { MemoryStorage, SQLiteStorage } from '../src';
import type { TaskRecord, TaskStore } from '../src/tasks';
import { TaskStoreQueue, WorkerPool } from '../src/tasks';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

interface RunResult {
  executed: Map<string, number>;
  latencies: number[];
  elapsedMs: number;
}

function makeTask(sessionId: string, createdAt: number): TaskRecord {
  const id = randomUUID();
  return {
    id,
    rootId: id,
    sessionId,
    prompt: 'throughput test',
    status: 'queued',
    attempt: 0,
    maxAttempts: 3,
    createdAt,
    updatedAt: createdAt,
  };
}

async function runLoad(
  store: TaskStore,
  sessionId: string,
  total: number,
  workers: number,
): Promise<RunResult> {
  const queue = new TaskStoreQueue(store);
  const executed = new Map<string, number>();
  const latencies: number[] = [];
  const createdAt = Date.now();

  for (let index = 0; index < total; index++) {
    await store.createTask(makeTask(sessionId, createdAt));
  }

  const pools = Array.from({ length: workers }, (_, index) => new WorkerPool({
    workerId: `load-worker-${index}`,
    queue,
    slots: 1,
    pollIntervalMs: 2,
    execute: async lease => {
      executed.set(lease.taskId, (executed.get(lease.taskId) ?? 0) + 1);
      await queue.ack(lease, { summary: 'ok' });
      latencies.push(Date.now() - createdAt);
    },
  }));

  const startedAt = Date.now();
  for (const pool of pools) pool.start();
  try {
    const deadline = startedAt + 60_000;
    while (executed.size < total) {
      if (Date.now() > deadline) {
        throw new Error(`load test timed out: ${executed.size}/${total} executed`);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally {
    for (const pool of pools) await pool.stop();
  }

  return { executed, latencies, elapsedMs: Date.now() - startedAt };
}

function percentile(values: number[], ratio: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1);
  return sorted[index];
}

async function main(): Promise<void> {
  // 1. 1000 短任务 / 4 worker（memory）
  const memoryStorage = new MemoryStorage();
  const memorySession = 'throughput-memory';
  await memoryStorage.createSession(memorySession, 'Memory');
  const memoryRun = await runLoad(memoryStorage.getTaskStore(), memorySession, 1_000, 4);
  const memoryTasks = await memoryStorage.getTaskStore().listTasks({ sessionId: memorySession });
  const memoryDuplicates = [...memoryRun.executed.values()].filter(count => count !== 1);
  assert(memoryDuplicates.length === 0, `memory: every task runs exactly once, duplicated=${memoryDuplicates.length}`);
  assert(
    memoryTasks.every(task => task.status === 'completed'),
    'memory: every task is completed',
  );
  const memoryThroughput = 1_000 / (memoryRun.elapsedMs / 1_000);
  const memoryP95 = percentile(memoryRun.latencies, 0.95);
  assert(memoryThroughput >= 200, `memory: throughput ${memoryThroughput.toFixed(0)}/s >= 200/s`);
  assert(memoryP95 <= 5_000, `memory: p95 latency ${memoryP95}ms <= 5000ms`);

  // 2. 200 短任务 / 4 worker（SQLite，真实写事务）
  const dbPath = join(tmpdir(), `plain-agent-throughput-${randomUUID()}.db`);
  const sqliteStorage = new SQLiteStorage(dbPath);
  try {
    const sqliteSession = 'throughput-sqlite';
    await sqliteStorage.createSession(sqliteSession, 'SQLite');
    const sqliteRun = await runLoad(sqliteStorage.getTaskStore(), sqliteSession, 200, 4);
    const sqliteTasks = await sqliteStorage.getTaskStore().listTasks({ sessionId: sqliteSession });
    const sqliteDuplicates = [...sqliteRun.executed.values()].filter(count => count !== 1);
    assert(sqliteDuplicates.length === 0, `sqlite: every task runs exactly once, duplicated=${sqliteDuplicates.length}`);
    assert(
      sqliteTasks.every(task => task.status === 'completed'),
      'sqlite: every task is completed',
    );
    const sqliteThroughput = 200 / (sqliteRun.elapsedMs / 1_000);
    console.log(
      `memory: 1000 tasks / 4 workers in ${memoryRun.elapsedMs}ms ` +
      `(${memoryThroughput.toFixed(0)} tasks/s, p95=${memoryP95}ms)`,
    );
    console.log(
      `sqlite: 200 tasks / 4 workers in ${sqliteRun.elapsedMs}ms ` +
      `(${sqliteThroughput.toFixed(0)} tasks/s, p95=${percentile(sqliteRun.latencies, 0.95)}ms)`,
    );
  } finally {
    sqliteStorage.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }

  console.log('worker-throughput: load tests passed');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
