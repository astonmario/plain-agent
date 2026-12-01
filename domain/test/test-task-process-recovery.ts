/**
 * P3-B 回归：后台进程持久化观察与 waiting_process 恢复。
 *
 * 覆盖（对应 docs/long-task-persistence-next-plan.md §2.2 的验收项）：
 * 1. spawn 之前已经有可查询的 process record，且 (taskId, attempt, callId) 幂等；
 * 2. 进程完成后数据库可读，重复完成不覆盖第一次结果；
 * 3. turn 结束时仍有 open 进程 -> waiting_process，释放租约；
 * 4. worker 重启后，仍存活的进程不会被重复启动，任务继续等待；
 * 5. 进程已结束 -> 唤醒一次、结果只回注一次、attempt 不变；
 * 6. PID 复用/状态未知 -> blocked，不重跑命令；
 * 7. Memory / SQLite 行为一致。
 */

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import { MemoryStorage, SQLiteStorage, TaskOrchestrator } from '../src';
import type {
  PlainAgent,
  SessionStorage,
  TaskStore,
} from '../src';
import { DurableProcessTracker, observeTaskProcesses } from '../src';
import { JobRegistry } from '../src/tools/jobs';
import type { BashJob } from '../src/tools/jobs';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const scratch = mkdtempSync(join(tmpdir(), 'plain-agent-process-'));

class DurableAgent extends EventEmitter {
  turns: string[] = [];
  resumes = 0;
  /** turn 期间写入后台进程记录（模拟 bash run_in_background） */
  onTurnHook?: (taskId: string) => Promise<void>;

  async runTurn(taskId: string, prompt: string): Promise<{ status: 'completed'; output: string }> {
    this.turns.push(prompt);
    await this.onTurnHook?.(taskId);
    return { status: 'completed', output: 'done' };
  }

  async resume(): Promise<{ status: 'completed'; output: string }> {
    this.resumes += 1;
    return { status: 'completed', output: 'resumed' };
  }

  stop(): void {}
  destroy(): void {
    this.removeAllListeners();
  }
}

interface Harness {
  storage: SessionStorage & { getTaskStore(): TaskStore; close?: () => void };
  store: TaskStore;
  orchestrator: TaskOrchestrator;
  agent: DurableAgent;
  sessionId: string;
}

function makeHarness(
  kind: 'memory' | 'sqlite',
  options: {
    workerId?: string;
    agent?: DurableAgent;
    dbPath?: string;
    existingStorage?: SessionStorage & { getTaskStore(): TaskStore; close?: () => void };
    processGraceMs?: number;
    processObservationIntervalMs?: number;
  } = {},
): Harness {
  const storage = options.existingStorage ?? (kind === 'sqlite'
    ? new SQLiteStorage(options.dbPath ?? join(scratch, `${randomUUID()}.db`))
    : new MemoryStorage());
  const agent = options.agent ?? new DurableAgent();
  const orchestrator = new TaskOrchestrator({
    taskStore: storage.getTaskStore(),
    sessionStorage: storage,
    workerId: options.workerId ?? `worker-${randomUUID()}`,
    workspaceRoot: scratch,
    verificationLogRoot: join(scratch, 'logs'),
    leaseRenewIntervalMs: 60_000,
    processGraceMs: options.processGraceMs,
    processObservationIntervalMs: options.processObservationIntervalMs ?? 60_000,
    createAgent: () => agent as unknown as PlainAgent,
  });
  return {
    storage,
    store: storage.getTaskStore(),
    orchestrator,
    agent,
    sessionId: `session-${randomUUID()}`,
  };
}

/** 起一个 turn，并在 turn 期间写入一条后台进程记录（模拟 bash run_in_background）。 */
async function runWithProcess(
  kind: 'memory' | 'sqlite',
  options: {
    pid?: number;
    settle?: boolean;
    status?: 'starting' | 'running';
    dbPath?: string;
  } = {},
): Promise<{ harness: Harness; taskId: string; processId: string }> {
  let processId = '';
  const agent = new DurableAgent();
  const harness = makeHarness(kind, { agent, dbPath: options.dbPath });
  agent.onTurnHook = async (taskId) => {
    const task = await harness.store.getTask(taskId);
    assert(task, '任务存在');
    const tracker = new DurableProcessTracker({ store: harness.store });
    const record = await tracker.intent({
      taskId,
      callId: 'call-1',
      command: 'sleep 10',
      cwd: scratch,
    });
    assert(record, '进程意图已落库');
    processId = record.id;
    if (options.status === 'running' || options.pid !== undefined) {
      await tracker.running(record.id, options.pid ?? process.pid);
    }
    if (options.settle) {
      await tracker.settled(record.id, {
        status: 'completed',
        exitCode: 0,
        outputTail: 'process finished ok',
      });
    }
  };
  const task = await harness.orchestrator.createTask(harness.sessionId, 'run background job');
  await harness.orchestrator.run(harness.sessionId, 'run background job', task.id);
  return { harness, taskId: task.id, processId };
}

async function testIntentBeforeSpawn(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 进程意图先落库且幂等]`);
  const { harness, taskId, processId } = await runWithProcess(kind);
  const record = await harness.store.getProcess(processId);
  assert(record, '进程记录可查询');
  assert(record.taskId === taskId, '进程归属任务');
  assert(record.attempt === 1, `attempt 记录为 1，实际 ${record.attempt}`);
  assert(record.status === 'starting', `状态为 starting，实际 ${record.status}`);
  assert(record.fingerprint.length === 16, '指纹已计算');

  const again = await harness.store.createProcess({
    taskId,
    attempt: 1,
    callId: 'call-1',
    command: 'sleep 10',
    cwd: scratch,
  });
  assert(again.id === processId, '重复 intent 返回同一条记录');

  const events = await harness.store.listEvents(taskId);
  const intents = events.filter(event => event.type === 'process-intent');
  assert(intents.length === 1, `process-intent 只写一次，实际 ${intents.length}`);
  harness.orchestrator.shutdown();
}

async function testSettleIdempotent(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 终态写入幂等，不覆盖第一次结果]`);
  const { harness, processId } = await runWithProcess(kind);
  const first = await harness.store.finishProcess(processId, {
    status: 'completed',
    exitCode: 0,
    outputTail: 'first tail',
  });
  assert(first, '首次终态写入成功');

  const second = await harness.store.finishProcess(processId, {
    status: 'failed',
    exitCode: 9,
    outputTail: 'second tail',
  });
  assert(!second, '重复终态写入被拒绝');

  const record = await harness.store.getProcess(processId);
  assert(record, '记录存在');
  assert(record.status === 'completed', `状态保持 completed，实际 ${record.status}`);
  assert(record.exitCode === 0, 'exit code 保持 0');
  assert(record.outputTail === 'first tail', '输出保持第一次的尾部');

  const events = (await harness.store.listEvents(record.taskId))
    .filter(event => event.type.startsWith('process-'));
  const terminals = events.filter(event =>
    ['process-completed', 'process-failed', 'process-cancelled', 'process-unknown'].includes(event.type),
  );
  assert(terminals.length === 1, `终态事件只写一次，实际 ${terminals.length}`);
  harness.orchestrator.shutdown();
}

async function testParkWhenProcessOpen(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} turn 结束后仍有后台进程 -> waiting_process]`);
  const { harness, taskId } = await runWithProcess(kind);
  const task = await harness.store.getTask(taskId);
  assert(task, '任务存在');
  assert(task.status === 'waiting_process', `任务进入 waiting_process，实际 ${task.status}`);
  assert(task.leaseOwner === undefined, '等待状态释放了 lease');
  assert(task.leaseUntil === undefined, '等待状态清空了 leaseUntil');
  assert(task.attempt === 1, `attempt 保持 1，实际 ${task.attempt}`);
  harness.orchestrator.shutdown();
}

async function testRestartKeepsWaiting(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 重启后进程仍存活 -> 继续等待且不重复启动]`);
  const { harness, taskId } = await runWithProcess(kind, { pid: process.pid });
  assert((await harness.store.getTask(taskId))?.status === 'waiting_process', '先进入等待');

  // 模拟 worker 重启：新的 orchestrator / 新 workerId，同一个 TaskStore。
  const agent2 = new DurableAgent();
  const restarted = new TaskOrchestrator({
    taskStore: harness.store,
    sessionStorage: harness.storage,
    workerId: `worker-${randomUUID()}`,
    workspaceRoot: scratch,
    leaseRenewIntervalMs: 60_000,
    processObservationIntervalMs: 60_000,
    createAgent: () => agent2 as unknown as PlainAgent,
  });
  const result = await restarted.recover();
  assert(result.failed === 0, `recover 不报错，failed=${result.failed}`);

  const after = await harness.store.getTask(taskId);
  assert(after?.status === 'waiting_process', `仍然等待，实际 ${after?.status}`);
  assert(agent2.turns.length === 0, '没有重新执行 Agent turn');
  assert(agent2.resumes === 0, '没有回放 checkpoint');
  restarted.shutdown();
  harness.orchestrator.shutdown();
}

async function testSettledWakesOnce(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 进程结束后唤醒一次，结果只回注一次]`);
  const { harness, taskId, processId } = await runWithProcess(kind, { pid: process.pid });
  await harness.store.finishProcess(processId, {
    status: 'completed',
    exitCode: 0,
    outputTail: 'built ok',
  });

  const result = await harness.orchestrator.recover();
  assert(result.failed === 0, `recover 不报错，failed=${result.failed}`);

  const task = await harness.store.getTask(taskId);
  assert(task?.status === 'completed', `任务完成，实际 ${task?.status}`);
  assert(task?.attempt === 1, `唤醒不升 attempt，实际 ${task?.attempt}`);

  const messages = await harness.storage.loadMessages(harness.sessionId, taskId);
  const injected = messages.filter(
    message => message.role === 'user' && (message.content ?? '').includes('后台进程已经结束'),
  );
  assert(injected.length === 1, `结果注入一次，实际 ${injected.length}`);
  assert((injected[0].content ?? '').includes('built ok'), '注入内容包含进程输出尾部');

  const unconsumed = await harness.store.listUnconsumedProcesses(taskId);
  assert(unconsumed.length === 0, '结果已标记回注');

  // 再 recover 一次：没有新结果，不应该再注入。
  await harness.orchestrator.recover();
  const messagesAfter = await harness.storage.loadMessages(harness.sessionId, taskId);
  const injectedAfter = messagesAfter.filter(
    message => message.role === 'user' && (message.content ?? '').includes('后台进程已经结束'),
  );
  assert(injectedAfter.length === 1, `重复 recover 不再注入，实际 ${injectedAfter.length}`);
  harness.orchestrator.shutdown();
}

async function testUnknownBlocks(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 进程状态未知 -> blocked，不重跑命令]`);
  // status='starting' 且没有 pid：崩溃可能发生在 spawn 前后，不可证明。
  const { harness, taskId } = await runWithProcess(kind, { status: 'starting' });
  assert((await harness.store.getTask(taskId))?.status === 'waiting_process', '先进入等待');

  // graceMs = -1：立即越过宽限窗口，暴露 unknown。
  const agent2 = new DurableAgent();
  const observer = new TaskOrchestrator({
    taskStore: harness.store,
    sessionStorage: harness.storage,
    workerId: `worker-${randomUUID()}`,
    workspaceRoot: scratch,
    leaseRenewIntervalMs: 60_000,
    processGraceMs: -1,
    processObservationIntervalMs: 60_000,
    createAgent: () => agent2 as unknown as PlainAgent,
  });
  const result = await observer.recover();
  assert(result.blocked === 1, `阻塞了一个任务，实际 ${result.blocked}`);

  const task = await harness.store.getTask(taskId);
  assert(task?.status === 'blocked', `任务 blocked，实际 ${task?.status}`);
  assert(task?.error?.includes('process-state-unknown') === true, `错误包含原因，实际 ${task?.error}`);
  assert(agent2.turns.length === 0, '没有重新执行命令');
  observer.shutdown();
  harness.orchestrator.shutdown();
}

async function testDeadPidBlocks(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} PID 已消失且无 terminal record -> blocked]`);
  const { harness, taskId } = await runWithProcess(kind, { pid: 999_999 });
  const agent2 = new DurableAgent();
  const observer = new TaskOrchestrator({
    taskStore: harness.store,
    sessionStorage: harness.storage,
    workerId: `worker-${randomUUID()}`,
    workspaceRoot: scratch,
    leaseRenewIntervalMs: 60_000,
    processGraceMs: -1,
    processObservationIntervalMs: 60_000,
    createAgent: () => agent2 as unknown as PlainAgent,
  });
  await observer.recover();
  const task = await harness.store.getTask(taskId);
  assert(task?.status === 'blocked', `任务 blocked，实际 ${task?.status}`);
  assert(agent2.turns.length === 0, '没有重复执行命令');
  observer.shutdown();
  harness.orchestrator.shutdown();
}

function testObservationHelpers(): void {
  console.log('\n[observeTaskProcesses 判定]');
  const base = {
    id: 'p1',
    taskId: 't1',
    attempt: 1,
    callId: 'c1',
    command: 'sleep 1',
    cwd: '/tmp',
    fingerprint: 'abc',
    startedAt: Date.now(),
    lastObservedAt: Date.now(),
  };
  const running = observeTaskProcesses([{ ...base, status: 'running', pid: 111 }], Date.now(), {
    alive: () => true,
  });
  assert(running.state === 'waiting', '存活进程 -> waiting');

  const settled = observeTaskProcesses([{ ...base, status: 'completed', exitCode: 0 }]);
  assert(settled.state === 'ready', '终态进程 -> ready');
  assert(settled.settled.length === 1, 'ready 时带上待回注记录');

  const unknown = observeTaskProcesses(
    [{ ...base, status: 'starting' }],
    Date.now() + 10_000,
    { graceMs: 1_000 },
  );
  assert(unknown.state === 'unknown', '未确认 spawn 且越过宽限 -> unknown');

  const dead = observeTaskProcesses(
    [{ ...base, status: 'running', pid: 4242 }],
    Date.now() + 10_000,
    { alive: () => false, graceMs: 1_000 },
  );
  assert(dead.state === 'unknown', 'pid 消失且越过宽限 -> unknown');

  const consumed = observeTaskProcesses([
    { ...base, status: 'completed', exitCode: 0, consumedAt: Date.now() },
  ]);
  assert(consumed.state === 'ready', '已回注的终态不影响 ready');
  assert(consumed.settled.length === 0, '已回注的不再重复返回');
}

async function testJobRegistryTracking(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} JobRegistry.launch 先落库再 spawn，退出后写终态]`);
  const harness = makeHarness(kind);
  const task = await harness.orchestrator.createTask(harness.sessionId, 'background job');
  const claimed = await harness.store.claimTask(task.id, 'worker-job');
  assert(claimed, '任务已 claim');

  const tracker = new DurableProcessTracker({ store: harness.store });
  const jobs = new JobRegistry();
  let settledJob: BashJob | undefined;
  const settled = new Promise<void>(resolve => {
    jobs.onSettled(job => {
      settledJob = job;
      resolve();
    });
  });

  try {
    const id = await jobs.launch(
      process.execPath,
      ['-e', 'console.log("job-hello")'],
      scratch,
      'test job',
      undefined,
      { taskId: task.id, callId: 'call-job', tracker },
    );

    const before = await harness.store.getProcessByCall(task.id, claimed.attempt, 'call-job');
    assert(before, 'launch 后立刻可查询进程记录');
    assert(before.status === 'running', `落库状态为 running，实际 ${before.status}`);
    assert(before.pid !== undefined, '已记录 pid');
    console.log(`  · job_id=${id} pid=${before.pid}`);

    await settled;

    const after = await harness.store.getProcessByCall(task.id, claimed.attempt, 'call-job');
    assert(after, '终态记录存在');
    assert(after.status === 'completed', `终态为 completed，实际 ${after.status}`);
    assert(after.exitCode === 0, `exit code 为 0，实际 ${after.exitCode}`);
    assert((after.outputTail ?? '').includes('job-hello'), '保存了输出尾部');
    assert(settledJob?.processId === after.id, 'onSettled 在终态落库后触发');

    const events = await harness.store.listEvents(task.id);
    assert(events.some(event => event.type === 'process-started'), '有 process-started 事件');
    assert(events.some(event => event.type === 'process-completed'), '有 process-completed 事件');
  } finally {
    jobs.killAll();
    harness.orchestrator.shutdown();
  }
}

async function testSqliteSurvivesReopen(): Promise<void> {
  console.log('\n[sqlite 进程记录跨连接可读]');
  const dbPath = join(scratch, `${randomUUID()}.db`);
  const { harness, taskId, processId } = await runWithProcess('sqlite', {
    pid: process.pid,
    dbPath,
  });
  harness.storage.close?.();
  harness.orchestrator.shutdown();

  const reopened = new SQLiteStorage(dbPath);
  const store = reopened.getTaskStore();
  const record = await store.getProcess(processId);
  assert(record, '重开数据库后进程记录仍可读');
  assert(record.taskId === taskId, '归属正确');
  assert(record.status === 'running', `状态保持 running，实际 ${record.status}`);
  const events = await store.listEvents(taskId);
  assert(events.some(event => event.type === 'process-started'), '事件仍然可读');
  reopened.close?.();
}

async function main(): Promise<void> {
  try {
    testObservationHelpers();
    for (const kind of ['memory', 'sqlite'] as const) {
      await testIntentBeforeSpawn(kind);
      await testSettleIdempotent(kind);
      await testParkWhenProcessOpen(kind);
      await testRestartKeepsWaiting(kind);
      await testSettledWakesOnce(kind);
      await testUnknownBlocks(kind);
      await testDeadPidBlocks(kind);
      await testJobRegistryTracking(kind);
    }
    await testSqliteSurvivesReopen();
    console.log('\n✅ 全部 P3-B 进程恢复测试通过');
  } catch (err) {
    console.error('\n❌ 测试失败:', err);
    process.exitCode = 1;
  }
}

void main();
