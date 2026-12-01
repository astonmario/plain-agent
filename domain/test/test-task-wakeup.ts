/**
 * P3-D 回归：统一唤醒器。
 *
 * 校验（对应 docs/long-task-persistence-next-plan.md §2.4）：
 * 1. 唤醒请求落库且幂等（taskId + reason + sourceId + attempt）；
 * 2. 优先级：用户显式决策 > 进程完成 > 手动；
 * 3. 条件不满足时保持等待（不消耗、不推进）；
 * 4. 条件满足时只调用 resume，不重复唤醒；
 * 5. 终态任务的唤醒被丢弃；
 * 6. resume 失败时释放回 pending，不丢事件；
 * 7. 并发 claim 不会重复处理。
 */

import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import { EventEmitter } from 'events';
import {
  MemoryStorage,
  SQLiteStorage,
  TaskOrchestrator,
  WakeupCoordinator,
} from '../src';
import type { PlainAgent, SessionStorage, TaskStore } from '../src';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const scratch = mkdtempSync(join(tmpdir(), 'plain-agent-wakeup-'));

interface Harness {
  storage: SessionStorage & { getTaskStore(): TaskStore; close?: () => void };
  store: TaskStore;
  coordinator: WakeupCoordinator;
  resumed: string[];
  failNextResume: boolean;
  sessionId: string;
}

function makeHarness(
  kind: 'memory' | 'sqlite',
  options: { retryDelayMs?: number; dbPath?: string } = {},
): Harness {
  const storage = kind === 'sqlite'
    ? new SQLiteStorage(options.dbPath ?? join(scratch, `${randomUUID()}.db`))
    : new MemoryStorage();
  const store = storage.getTaskStore();
  const harness: Harness = {
    storage,
    store,
    coordinator: undefined as unknown as WakeupCoordinator,
    resumed: [],
    failNextResume: false,
    sessionId: `session-${randomUUID()}`,
  };
  harness.coordinator = new WakeupCoordinator({
    store,
    workerId: 'worker-wakeup',
    resume: async (taskId: string) => {
      if (harness.failNextResume) {
        harness.failNextResume = false;
        throw new Error('resume failed on purpose');
      }
      harness.resumed.push(taskId);
    },
    retryDelayMs: options.retryDelayMs ?? 0,
  });
  return harness;
}

async function seedTask(
  harness: Harness,
  status: 'running' | 'waiting_user' | 'waiting_process' | 'completed',
): Promise<string> {
  await harness.storage.createSession(harness.sessionId, 'wakeup test');
  const now = Date.now();
  const id = randomUUID();
  await harness.store.createTask({
    id,
    rootId: id,
    sessionId: harness.sessionId,
    prompt: '唤醒测试',
    status: 'queued',
    attempt: 0,
    maxAttempts: 2,
    createdAt: now,
    updatedAt: now,
  });
  if (status === 'completed') {
    await harness.store.updateTask(id, {
      status: 'completed',
      attempt: 1,
      finishedAt: now,
      updatedAt: now,
    });
    return id;
  }
  const claimed = await harness.store.claimTask(id, 'worker-seed');
  assert(claimed?.attempt === 1, 'claim 后 attempt=1');
  await harness.store.updateTask(id, { status: 'running', attempt: 1 });
  if (status === 'waiting_user') {
    await harness.store.parkForUser(id, 'worker-seed', 1, 'approval-required');
  } else if (status === 'waiting_process') {
    await harness.store.parkAttempt(id, 'worker-seed', 1, 'waiting-for-background-process');
  } else {
    await harness.store.updateTask(id, {
      status: 'running',
      leaseOwner: 'worker-seed',
      leaseUntil: now + 60_000,
    });
  }
  return id;
}

async function testEnqueueIdempotent(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 唤醒幂等]`);
  const h = makeHarness(kind);
  const taskId = await seedTask(h, 'waiting_user');

  const first = await h.store.createWakeup({
    taskId,
    reason: 'approval_granted',
    sourceId: 'approval-1',
    attempt: 1,
  });
  const again = await h.store.createWakeup({
    taskId,
    reason: 'approval_granted',
    sourceId: 'approval-1',
    attempt: 1,
  });
  assert(first.id === again.id, '同键幂等，不重复入队');
  const otherAttempt = await h.store.createWakeup({
    taskId,
    reason: 'approval_granted',
    sourceId: 'approval-1',
    attempt: 2,
  });
  assert(otherAttempt.id !== first.id, '不同 attempt 是不同唤醒');
  assert((await h.store.listWakeups(taskId)).length === 2, '列表里有两条');
  h.storage.close?.();
}

async function testPriorityAndWaiting(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 优先级与等待条件]`);
  const h = makeHarness(kind);
  const taskId = await seedTask(h, 'waiting_user');
  const approval = await h.store.createApproval({
    taskId,
    attempt: 1,
    kind: 'permission',
    tool: 'bash',
    callId: 'call-1',
  });

  await h.store.createWakeup({
    taskId,
    reason: 'manual',
    sourceId: 'manual-1',
    attempt: 1,
  });
  await h.store.createWakeup({
    taskId,
    reason: 'approval_granted',
    sourceId: approval.id,
    attempt: 1,
  });

  const pending = await h.store.listPendingWakeups();
  assert(pending[0].reason === 'approval_granted', '用户决策优先级最高');

  // 还有 pending 审批：判定为等待，不推进
  const first = await h.coordinator.drain();
  assert(first.processed === 0, `pending 审批时不推进，processed=${first.processed}`);
  assert(first.waiting >= 1, '至少一条被标记等待');
  assert(h.resumed.length === 0, '没有调用 resume');

  // 决策后（approval_granted 仍然 pending，manual 也在）再 drain
  await h.store.decideApproval(approval.id, { status: 'allowed', decidedBy: 'cli' });
  const second = await h.coordinator.drain();
  assert(second.processed >= 1, `决策后推进，processed=${second.processed}`);
  assert(h.resumed[0] === taskId, 'resume 的是目标任务');

  // 已推进的唤醒被消费，不会重复
  const after = await h.store.listPendingWakeups();
  assert(after.length === 0, `pending 已清空，实际 ${after.length}`);
  const beforeCount = h.resumed.length;
  await h.coordinator.drain();
  assert(h.resumed.length === beforeCount, '重复 drain 不再唤醒');
  h.storage.close?.();
}

async function testProcessWakeup(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 进程唤醒等进程结束]`);
  const h = makeHarness(kind);
  const taskId = await seedTask(h, 'waiting_process');
  const proc = await h.store.createProcess({
    taskId,
    attempt: 1,
    callId: 'call-job',
    command: 'sleep 5',
    cwd: scratch,
  });
  await h.store.markProcessRunning(proc.id, process.pid);

  const wakeup = await h.store.createWakeup({
    taskId,
    reason: 'process_completed',
    sourceId: proc.id,
    attempt: 1,
  });
  assert(wakeup.status === 'pending', '进程完成唤醒入队');

  const first = await h.coordinator.drain();
  assert(first.processed === 0, '进程还在跑时不推进');

  await h.store.finishProcess(proc.id, { status: 'completed', exitCode: 0, outputTail: 'ok' });
  const second = await h.coordinator.drain();
  assert(second.processed === 1, `进程结束后推进，processed=${second.processed}`);
  assert(h.resumed[0] === taskId, 'resume 目标任务');
  h.storage.close?.();
}

async function testDroppedAndFailure(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 终态丢弃 + 失败释放]`);
  const h = makeHarness(kind);

  const doneTask = await seedTask(h, 'completed');
  await h.store.createWakeup({
    taskId: doneTask,
    reason: 'manual',
    sourceId: 'manual-done',
    attempt: 1,
  });
  const dropped = await h.coordinator.drain();
  assert(dropped.dropped === 1, `终态任务唤醒被丢弃，dropped=${dropped.dropped}`);
  assert(h.resumed.length === 0, '终态任务不 resume');
  const droppedWakeup = (await h.store.listWakeups(doneTask))[0];
  assert(droppedWakeup.status === 'consumed', '丢弃的唤醒标记 consumed');

  const userTask = await seedTask(h, 'waiting_user');
  await h.store.createWakeup({
    taskId: userTask,
    reason: 'approval_granted',
    sourceId: 'approval-x',
    attempt: 1,
  });
  h.failNextResume = true;
  const failed = await h.coordinator.drain();
  assert(failed.failed === 1, `resume 失败被统计，failed=${failed.failed}`);
  const released = (await h.store.listWakeups(userTask))[0];
  assert(released.status === 'pending', '失败后回到 pending，不丢事件');

  const retried = await h.coordinator.drain();
  assert(retried.processed === 1, '重试后成功');
  h.storage.close?.();
}

async function testClaimGuard(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} claim 互斥]`);
  const h = makeHarness(kind);
  const taskId = await seedTask(h, 'waiting_user');
  const wakeup = await h.store.createWakeup({
    taskId,
    reason: 'manual',
    sourceId: 'manual-claim',
    attempt: 1,
  });
  assert(await h.store.claimWakeup(wakeup.id, 'worker-a'), '第一个 worker claim 成功');
  assert(!(await h.store.claimWakeup(wakeup.id, 'worker-b')), '第二个 worker claim 失败');
  assert(await h.store.releaseWakeup(wakeup.id, 0), 'release 成功');
  assert(await h.store.claimWakeup(wakeup.id, 'worker-b'), '释放后可被其他 worker claim');
  h.storage.close?.();
}

async function testOrchestratorIntegration(): Promise<void> {
  console.log('\n[编排器：notifyWakeup -> drain -> resume 完成任务]');
  const h = makeHarness('memory');
  const taskId = await seedTask(h, 'waiting_user');
  const approval = await h.store.createApproval({
    taskId,
    attempt: 1,
    kind: 'permission',
    tool: 'bash',
    callId: 'call-orch',
  });
  await h.store.decideApproval(approval.id, { status: 'allowed', decidedBy: 'cli' });

  const { TaskOrchestrator } = await import('../src');
  const { EventEmitter } = await import('events');
  const agent = new (class FakeAgent extends EventEmitter {
    turns = 0;
    async runTurn(): Promise<{ status: 'completed'; output: string }> {
      this.turns += 1;
      return { status: 'completed', output: 'done after approval' };
    }
    async resume(): Promise<{ status: 'completed'; output: string }> {
      this.turns += 1;
      return { status: 'completed', output: 'done after approval' };
    }
    stop(): void {}
  })();

  const orchestrator = new TaskOrchestrator({
    taskStore: h.store,
    sessionStorage: h.storage,
    workerId: 'worker-orch',
    workspaceRoot: scratch,
    createAgent: () => agent as unknown as import('../src').PlainAgent,
  });

  await orchestrator.notifyWakeup({
    taskId,
    reason: 'approval_granted',
    sourceId: approval.id,
    attempt: 1,
  });
  assert((await h.store.listWakeups(taskId)).length === 1, 'notifyWakeup 落库一条唤醒');

  const drained = await orchestrator.drainWakeups();
  assert(drained.processed === 1, `唤醒器推进了一个任务，processed=${drained.processed}`);

  const after = await h.store.getTask(taskId);
  assert(after?.status === 'completed', `任务完成，实际 ${after?.status}`);
  assert(after?.attempt === 1, '唤醒不升 attempt');
  assert((await h.store.listPendingWakeups()).length === 0, '唤醒已消费');
  orchestrator.shutdown();
  h.storage.close?.();
}
async function seedChildTask(
  h: Harness,
  parentId: string,
  status: 'running' | 'completed',
): Promise<string> {
  const now = Date.now();
  const id = randomUUID();
  await h.store.createTask({
    id,
    parentId,
    rootId: parentId,
    sessionId: h.sessionId,
    prompt: 'child task',
    status: 'queued',
    attempt: 0,
    maxAttempts: 2,
    createdAt: now,
    updatedAt: now,
  });
  const claimed = await h.store.claimTask(id, 'worker-child');
  assert(claimed?.attempt === 1, '子任务 claim 成功');
  if (status === 'completed') {
    await h.store.finishAttempt(id, 'worker-child', 1, 'completed', { output: 'child done' });
  }
  return id;
}

async function testChildParkAndWake(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} waiting_child 释放租约，子任务结束才唤醒]`);
  const h = makeHarness(kind);
  const parentId = await seedTask(h, 'running');
  const childId = await seedChildTask(h, parentId, 'running');

  assert(await h.store.parkForChild(parentId, 'worker-seed', 1, [childId]), 'parkForChild 成功');
  const parked = await h.store.getTask(parentId);
  assert(parked?.status === 'waiting_child', `状态 waiting_child，实际 ${parked?.status}`);
  assert(parked?.leaseOwner === undefined, '释放了租约');
  assert(parked?.attempt === 1, 'attempt 不变');

  assert(await h.store.wakeFromChild(parentId, 'worker-other') === null, '子任务还在跑时不唤醒');

  await h.store.finishAttempt(childId, 'worker-child', 1, 'completed', { output: 'child done' });
  const woken = await h.store.wakeFromChild(parentId, 'worker-other');
  assert(woken?.status === 'running', `唤醒后 running，实际 ${woken?.status}`);
  assert(woken?.attempt === 1, '唤醒不升 attempt');
  h.storage.close?.();
}

async function testChildWakeup(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} child_completed 唤醒等子任务结束]`);
  const h = makeHarness(kind);
  const parentId = await seedTask(h, 'running');
  const childId = await seedChildTask(h, parentId, 'running');
  await h.store.parkForChild(parentId, 'worker-seed', 1, [childId]);

  await h.store.createWakeup({
    taskId: parentId,
    reason: 'child_completed',
    sourceId: childId,
    attempt: 1,
  });
  const first = await h.coordinator.drain();
  assert(first.processed === 0, `子任务还在跑时不推进，processed=${first.processed}`);
  assert(h.resumed.length === 0, '没有调用 resume');

  await h.store.finishAttempt(childId, 'worker-child', 1, 'completed', { output: 'child done' });
  const second = await h.coordinator.drain();
  assert(second.processed === 1, `子任务结束后推进，processed=${second.processed}`);
  assert(h.resumed[0] === parentId, 'resume 的是父任务');
  h.storage.close?.();
}

async function testOrchestratorChildWait(): Promise<void> {
  console.log('\n[编排器：waiting_child -> 子任务完成 -> 恢复完成]');
  const h = makeHarness('memory');
  const agent = new (class FakeAgent extends EventEmitter {
    turns = 0;
    async runTurn(): Promise<
      { status: 'waiting_child'; childIds: string[]; reason: string } |
      { status: 'completed'; output: string }
    > {
      this.turns += 1;
      if (this.turns > 1) return { status: 'completed', output: 'parent done' };
      return { status: 'waiting_child', childIds: [childIdRef.current], reason: 'waiting-for-children' };
    }
    async resume(): Promise<{ status: 'completed'; output: string }> {
      this.turns += 1;
      return { status: 'completed', output: 'parent done' };
    }
    stop(): void {}
  })();
  const childIdRef = { current: '' };

  const orchestrator = new TaskOrchestrator({
    taskStore: h.store,
    sessionStorage: h.storage,
    workerId: 'worker-orch',
    workspaceRoot: scratch,
    createAgent: () => agent as unknown as PlainAgent,
  });

  const parent = await orchestrator.createTask(h.sessionId, 'parent waiting for child');
  childIdRef.current = await seedChildTask(h, parent.id, 'running');

  const output = await orchestrator.run(h.sessionId, 'parent waiting for child', parent.id);
  assert(output.includes('waiting_child'), `返回等待提示，实际 ${output}`);
  const parked = await h.store.getTask(parent.id);
  assert(parked?.status === 'waiting_child', `任务 waiting_child，实际 ${parked?.status}`);
  assert(parked?.leaseOwner === undefined, '父任务释放了租约');

  await h.store.finishAttempt(childIdRef.current, 'worker-child', 1, 'completed', {
    output: 'child done',
  });
  await orchestrator.notifyWakeup({
    taskId: parent.id,
    reason: 'child_completed',
    sourceId: childIdRef.current,
    attempt: 1,
  });
  const drained = await orchestrator.drainWakeups();
  assert(drained.processed === 1, `唤醒器推进一次，processed=${drained.processed}`);

  const after = await h.store.getTask(parent.id);
  assert(after?.status === 'completed', `父任务完成，实际 ${after?.status}`);
  assert((agent.turns as number) === 2, '唤醒后继续执行了一次 turn');
  assert(after?.attempt === 1, '唤醒不升 attempt');
  orchestrator.shutdown();
  h.storage.close?.();
}

async function main(): Promise<void> {
  try {
    for (const kind of ['memory', 'sqlite'] as const) {
      await testEnqueueIdempotent(kind);
      await testPriorityAndWaiting(kind);
      await testProcessWakeup(kind);
      await testDroppedAndFailure(kind);
      await testClaimGuard(kind);
      await testChildParkAndWake(kind);
      await testChildWakeup(kind);
    }
    await testOrchestratorIntegration();
    await testOrchestratorChildWait();
    console.log('\n✅ 全部 P3-D 唤醒器测试通过');
  } catch (err) {
    console.error('\n❌ 测试失败:', err);
    process.exitCode = 1;
  }
}

void main();
