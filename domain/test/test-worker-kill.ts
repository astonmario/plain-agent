/**
 * P2 验收：真进程 kill 后，任务在租约 TTL 内被另一个 worker 接管。
 *
 * 1. 子进程（真实 Node 进程）在同一个 SQLite 上领取任务并写入一次「副作用」；
 * 2. 父进程用 taskkill 杀掉整个子进程树，子进程不再续租；
 * 3. 父进程在租约 TTL 内 claim 成功，attempt 递增到 2；
 * 4. 副作用幂等：父进程看到 checkpoint 标记就跳过已完成的那一步，副作用只发生一次；
 * 5. 已死 worker 的租约无法再写库（ack 被 fencing 拒绝）。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { SQLiteStorage } from '../src';
import type { TaskRecord } from '../src/tasks';
import { TaskStoreQueue } from '../src/tasks';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const tsxCli = fileURLToPath(new URL('../../node_modules/tsx/dist/cli.mjs', import.meta.url));
const childScript = fileURLToPath(new URL('./fixtures/worker-kill-child.ts', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'plain-agent-worker-kill-'));
const leaseMs = 600;

function waitForClaim(child: ChildProcess): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`child did not claim in time\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 20_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes('claimed')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`child exited before claiming (code=${code})\n${stderr}`));
    });
  });
}

function killTree(child: ChildProcess): void {
  if (process.platform === 'win32') {
    if (child.pid !== undefined) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    }
    return;
  }
  child.kill('SIGKILL');
}

async function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker did not exit after kill')), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function main(): Promise<void> {
  const dbPath = join(scratch, `${randomUUID()}.db`);
  const sideEffectPath = join(scratch, 'side-effects.log');
  const markerPath = join(scratch, 'checkpoint.marker');
  const sessionId = `kill-${randomUUID()}`;

  const storage = new SQLiteStorage(dbPath);
  const store = storage.getTaskStore();
  const queue = new TaskStoreQueue(store);
  const now = Date.now();
  const task: TaskRecord = {
    id: randomUUID(),
    rootId: '',
    sessionId,
    prompt: 'kill takeover test',
    status: 'queued',
    attempt: 0,
    maxAttempts: 3,
    createdAt: now,
    updatedAt: now,
  };
  task.rootId = task.id;
  await storage.createSession(sessionId, 'Kill');
  await store.createTask(task);

  const child = spawn(
    process.execPath,
    [tsxCli, childScript, dbPath, task.id, sideEffectPath, markerPath],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  await waitForClaim(child);

  const leased = await store.getTask(task.id);
  assert(leased?.status === 'running', `child claimed the task, got ${leased?.status}`);
  assert(leased?.leaseOwner === 'child-worker', `child owns the lease, got ${leased?.leaseOwner}`);
  assert(leased?.attempt === 1, `child attempt is 1, got ${leased?.attempt}`);
  assert(
    readFileSync(sideEffectPath, 'utf-8').trim().split('\n').length === 1,
    'the child performed the side effect exactly once before the crash',
  );

  const killedAt = Date.now();
  killTree(child);
  await waitForExit(child);

  // 等租约真实过期后接管；这里不修改库里的 leaseUntil，走真实的 TTL 路径。
  const deadline = killedAt + 5_000;
  let takeover = null;
  while (Date.now() < deadline) {
    takeover = await queue.claim('parent-worker', { taskId: task.id });
    if (takeover) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const takeoverMs = Date.now() - killedAt;
  assert(takeover, 'parent worker takes over the crashed task');
  assert(takeover.attempt === 2, `takeover increments the attempt, got ${takeover.attempt}`);
  assert(
    takeoverMs < 3_000,
    `takeover happens within the lease ttl window, took ${takeoverMs}ms (ttl=${leaseMs}ms)`,
  );

  // 副作用幂等：checkpoint 标记存在就跳过那一步，副作用只保留一次。
  if (!existsSync(markerPath)) {
    appendFileSync(sideEffectPath, 'tool-ran attempt=parent\n');
  }
  const sideEffects = readFileSync(sideEffectPath, 'utf-8').trim().split('\n');
  assert(sideEffects.length === 1, `side effect is not repeated, got ${sideEffects.length} lines`);
  assert(sideEffects[0].includes('attempt=1'), 'the repeated step is the one already completed');

  // 已死 worker 的租约不能覆盖接管结果。
  assert(
    !(await queue.ack({
      taskId: task.id,
      workerId: 'child-worker',
      attempt: 1,
      leaseId: 0,
      leaseUntil: 0,
    })),
    'the crashed worker cannot ack after takeover',
  );
  assert(await queue.ack(takeover), 'the new owner acks the task');
  const finished = await store.getTask(task.id);
  assert(finished?.status === 'completed', `task completes once, got ${finished?.status}`);

  storage.close();
  rmSync(scratch, { recursive: true, force: true });
  console.log('worker-kill: real process kill takeover passed');
}

main().catch(error => {
  rmSync(scratch, { recursive: true, force: true });
  console.error(error);
  process.exit(1);
});
