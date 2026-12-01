/**
 * P2-B 回归：Worker 注册表。
 *
 * 同一套断言跑在 MemoryTaskStore 与 SQLiteTaskStore 上，确认：
 * 1. 注册落库能力标签、槽位并写入首次心跳；
 * 2. 同名 worker 重启时刷新槽位/能力但保留 startedAt；
 * 3. 心跳更新 active/slots，未注册的 worker 返回 false；
 * 4. 超过 TTL 未心跳的 worker 从存活列表消失并可被清理；
 * 5. WorkerRegistry 封装提供默认 TTL、默认槽位与存活过滤。
 */

import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { rmSync } from 'fs';
import { MemoryStorage, SQLiteStorage } from '../src';
import type { TaskStore } from '../src/tasks';
import { WorkerRegistry } from '../src/tasks';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function exerciseRegistry(name: string, store: TaskStore): Promise<void> {
  const registry = new WorkerRegistry({ store, ttlMs: 1_000 });

  // 1. 注册写入能力标签、槽位与首次心跳。
  const workerId = `${name}-worker`;
  const registered = await registry.register({
    workerId,
    capabilities: { os: 'win32', sandbox: 'local-process', tools: ['bash'], labels: ['local'] },
    slots: 2,
  });
  assert(registered.workerId === workerId, `${name}: registration keeps worker id`);
  assert(registered.active === 0, `${name}: registration starts with zero active slots`);
  assert(registered.slots === 2, `${name}: registration keeps slot budget`);
  assert(registered.capabilities.os === 'win32', `${name}: capabilities are persisted`);
  assert(
    JSON.stringify(registered.capabilities.tools) === JSON.stringify(['bash']),
    `${name}: tool list survives the roundtrip`,
  );
  assert(registered.heartbeatAt >= registered.startedAt, `${name}: first heartbeat is recorded`);

  const fetched = await store.getWorker(workerId);
  assert(fetched?.capabilities.sandbox === 'local-process', `${name}: capabilities are readable`);

  // 2. 同名 worker 重启：刷新槽位与能力，保留 startedAt。
  const restarted = await registry.register({
    workerId,
    capabilities: { os: 'win32', sandbox: 'job-object' },
    slots: 4,
    active: 1,
  });
  assert(restarted.startedAt === registered.startedAt, `${name}: restart keeps startedAt`);
  assert(restarted.slots === 4, `${name}: restart refreshes slots`);
  assert(restarted.active === 1, `${name}: restart restores active count`);
  assert(restarted.capabilities.sandbox === 'job-object', `${name}: restart refreshes capabilities`);

  // 3. 心跳更新槽位占用；未注册的 worker 被拒绝。
  assert(
    !(await registry.heartbeat(`${name}-ghost`, { active: 1 })),
    `${name}: heartbeat from an unknown worker is rejected`,
  );
  assert(await registry.heartbeat(workerId, { active: 2 }), `${name}: heartbeat is accepted`);
  assert(
    (await store.getWorker(workerId))?.active === 2,
    `${name}: heartbeat updates active slots`,
  );
  assert(await registry.heartbeat(workerId), `${name}: heartbeat without patch is accepted`);

  // 4. 超时 worker 从存活列表消失并可被清理。
  const peers = [`${name}-worker-b`, `${name}-worker-c`];
  for (const peer of peers) {
    await registry.register({
      workerId: peer,
      capabilities: { os: 'linux', sandbox: 'container' },
      slots: 1,
    });
  }
  const alive = await store.listWorkers();
  assert(alive.length === 3, `${name}: all workers are listed without a ttl filter`);
  assert(alive[0].heartbeatAt <= alive[alive.length - 1].heartbeatAt,
    `${name}: workers are listed by heartbeat order`);

  const later = Date.now() + 60_000;
  assert(
    (await store.listWorkers({ ttlMs: 1_000, now: later })).length === 0,
    `${name}: stale workers are filtered out of the alive list`,
  );
  assert(
    (await store.listWorkers({ ttlMs: 1_000 })).length === 3,
    `${name}: fresh heartbeats stay alive`,
  );
  assert(
    (await store.pruneWorkers(1_000, later)) === 3,
    `${name}: prune removes every stale worker`,
  );
  assert((await store.getWorker(workerId)) === null, `${name}: pruned worker is gone`);
  assert((await store.pruneWorkers(1_000, later)) === 0, `${name}: prune is idempotent`);

  // 5. WorkerRegistry 的存活判定使用注入时钟。
  let clock = Date.now();
  const clocked = new WorkerRegistry({ store, ttlMs: 1_000, now: () => clock });
  await clocked.register({
    workerId: `${name}-clocked`,
    capabilities: { os: 'win32', sandbox: 'local-process' },
    slots: 1,
  });
  assert((await clocked.listAlive()).length === 1, `${name}: clocked worker is alive`);
  clock += 5_000;
  assert((await clocked.listAlive()).length === 0, `${name}: clocked worker expires with ttl`);
  assert((await clocked.prune()) === 1, `${name}: registry prune uses the injected clock`);
  assert(
    !(await clocked.heartbeat(`${name}-clocked`, { active: 1 })),
    `${name}: heartbeat after prune re-registers nothing`,
  );
}

async function exerciseMemoryRegistry(): Promise<void> {
  const storage = new MemoryStorage();
  await exerciseRegistry('memory', storage.getTaskStore());
}

async function exerciseSQLiteRegistry(): Promise<void> {
  const dbPath = join(tmpdir(), `plain-agent-workers-${randomUUID()}.db`);
  const storage = new SQLiteStorage(dbPath);
  try {
    await exerciseRegistry('sqlite', storage.getTaskStore());
  } finally {
    storage.close();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
}

async function main(): Promise<void> {
  await exerciseMemoryRegistry();
  await exerciseSQLiteRegistry();
  console.log('worker-registry: all assertions passed (memory + sqlite)');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
