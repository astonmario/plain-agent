/**
 * 真进程 kill 测试的子进程：领取任务、写入一次副作用、然后空转等待被父进程杀掉。
 *
 * 参数：dbPath taskId sideEffectPath markerPath
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { SQLiteStorage } from '../../src';
import { TaskStoreQueue } from '../../src/tasks';

const [dbPath, taskId, sideEffectPath, markerPath] = process.argv.slice(2);

async function main(): Promise<void> {
  // 短租约：父进程不必等 60s 就能观察到 TTL 过期后的接管。
  const storage = new SQLiteStorage(dbPath);
  const queue = new TaskStoreQueue(storage.getTaskStore(600));
  const lease = await queue.claim('child-worker', { taskId });
  if (!lease) {
    console.error('child-worker failed to claim the task');
    process.exit(2);
  }

  appendFileSync(sideEffectPath, `tool-ran attempt=${lease.attempt}\n`);
  writeFileSync(markerPath, `attempt=${lease.attempt}`);
  process.stdout.write(`claimed attempt=${lease.attempt}\n`);

  // 不再续租：租约过期后父进程应当接管；进程本身保持存活直到被 kill。
  setInterval(() => {}, 1_000);
  setTimeout(() => process.exit(0), 20_000);
}

void main().catch(error => {
  console.error(error);
  process.exit(1);
});
