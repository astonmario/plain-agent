/**
 * P3-C 回归：审批持久化与 waiting_user 恢复。
 *
 * 覆盖（对应 docs/long-task-persistence-next-plan.md §2.3 的验收项）：
 * 1. 审批落库，(taskId, attempt, callId) 幂等；
 * 2. 只能决策一次，拒绝/过期/取消都有明确结果；
 * 3. stale attempt 的审批不能被新 attempt 消费；
 * 4. turn 返回 waiting_user -> 任务释放租约等待，attempt 不变；
 * 5. 还有 pending 审批时不能唤醒；决策后唤醒并继续同一次 attempt；
 * 6. Memory / SQLite 行为一致，重启后可查询 pending approval。
 */

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import { mkdtempSync } from 'fs';
import { askQuestionTool, MemoryStorage, SQLiteStorage, TaskOrchestrator } from '../src';
import type {
  PlainAgent,
  SessionStorage,
  TaskApprovalRecord,
  TaskStore,
  ToolContext,
} from '../src';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const scratch = mkdtempSync(join(tmpdir(), 'plain-agent-approval-'));

/** 模拟真实 Agent 的契约：需要审批时返回 waiting_user，而不是抛错。 */
class ApprovalAgent extends EventEmitter {
  turns = 0;
  resumes = 0;

  constructor(
    private readonly store: TaskStore,
    private readonly tool = 'bash',
  ) {
    super();
  }

  async runTurn(taskId: string): Promise<{
    status: 'waiting_user' | 'completed';
    approvalId?: string;
    output?: string;
    reason?: string;
    checkpointId?: string;
  }> {
    this.turns += 1;
    const task = await this.store.getTask(taskId);
    assert(task, '任务存在');
    // 与真实 Agent 一致：审批状态从库里读，不依赖实例内存（重启后同样成立）
    const existing = await this.store.findApprovalForCall(taskId, task.attempt, 'call_approval_1');
    if (existing?.status === 'allowed') {
      return { status: 'completed', output: 'approved and finished' };
    }
    if (existing) {
      return {
        status: 'waiting_user',
        approvalId: existing.id,
        reason: `approval-required: ${existing.tool ?? this.tool}`,
        checkpointId: task.checkpointId,
      };
    }
    const approval = await this.store.createApproval({
      taskId,
      attempt: task.attempt,
      kind: 'permission',
      tool: this.tool,
      args: { command: 'rm -rf build' },
      callId: 'call_approval_1',
    });
    return {
      status: 'waiting_user',
      approvalId: approval.id,
      reason: `approval-required: ${this.tool}`,
      checkpointId: task.checkpointId,
    };
  }

  async resume(): Promise<{ status: 'completed'; output: string }> {
    this.resumes += 1;
    return { status: 'completed', output: 'approved and finished' };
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
  agent: ApprovalAgent;
  sessionId: string;
}

function makeHarness(
  kind: 'memory' | 'sqlite',
  options: {
    dbPath?: string;
    existingStorage?: SessionStorage & { getTaskStore(): TaskStore; close?: () => void };
    agent?: ApprovalAgent;
  } = {},
): Harness {
  const storage = options.existingStorage ?? (kind === 'sqlite'
    ? new SQLiteStorage(options.dbPath ?? join(scratch, `${randomUUID()}.db`))
    : new MemoryStorage());
  const agent = options.agent ?? new ApprovalAgent(storage.getTaskStore());
  const orchestrator = new TaskOrchestrator({
    taskStore: storage.getTaskStore(),
    sessionStorage: storage,
    workerId: `worker-${randomUUID()}`,
    workspaceRoot: scratch,
    leaseRenewIntervalMs: 60_000,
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

async function seedRunningTask(h: Harness): Promise<string> {
  await h.storage.createSession(h.sessionId, 'approval test');
  const store = h.store;
  const sessionId = h.sessionId;
  const now = Date.now();
  const id = randomUUID();
  await store.createTask({
    id,
    rootId: id,
    sessionId,
    prompt: '需要审批的任务',
    status: 'queued',
    attempt: 0,
    maxAttempts: 2,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function testApprovalStoreIdempotent(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 审批落库幂等 + 只能决策一次]`);
  const h = makeHarness(kind);
  const taskId = await seedRunningTask(h);

  const first = await h.store.createApproval({
    taskId,
    attempt: 1,
    kind: 'permission',
    tool: 'bash',
    args: { command: 'ls' },
    callId: 'call-1',
  });
  const again = await h.store.createApproval({
    taskId,
    attempt: 1,
    kind: 'permission',
    tool: 'bash',
    args: { command: 'ls' },
    callId: 'call-1',
  });
  assert(first.id === again.id, '同 callId 幂等，不重复建审批');
  assert(first.status === 'pending', '初始状态 pending');
  assert((await h.store.listPendingApprovals(taskId)).length === 1, 'pending 列表有一条');

  assert(await h.store.decideApproval(first.id, { status: 'allowed', decidedBy: 'cli' }), '首次决策成功');
  assert(!(await h.store.decideApproval(first.id, { status: 'denied' })), '二次决策被拒绝');
  const decided = await h.store.getApproval(first.id);
  assert(decided?.status === 'allowed', `状态保持 allowed，实际 ${decided?.status}`);
  assert(decided?.decidedBy === 'cli', '记录决策人');

  const events = (await h.store.listEvents(taskId)).map(event => event.type);
  assert(events.includes('approval-required'), '有 approval-required 事件');
  assert(events.includes('approval-decided'), '有 approval-decided 事件');
  h.orchestrator.shutdown();
}

async function testExpiredAndStale(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 过期与 stale attempt]`);
  const h = makeHarness(kind);
  const taskId = await seedRunningTask(h);

  const expired = await h.store.createApproval({
    taskId,
    attempt: 1,
    kind: 'permission',
    tool: 'bash',
    callId: 'call-expired',
    expiresAt: Date.now() - 1_000,
  });
  assert((await h.store.listPendingApprovals(taskId)).length === 0, '过期审批不在 pending 列表');
  assert(!(await h.store.decideApproval(expired.id, { status: 'allowed' })), '过期审批不能决策');
  assert(await h.store.expireApprovals() >= 1, 'expireApprovals 标记了过期记录');
  assert((await h.store.getApproval(expired.id))?.status === 'expired', '状态变为 expired');

  // stale attempt：approval 绑定 attempt 1，新 attempt 不认它
  const stale = await h.store.createApproval({
    taskId,
    attempt: 1,
    kind: 'permission',
    tool: 'bash',
    callId: 'call-stale',
  });
  await h.store.decideApproval(stale.id, { status: 'allowed' });
  const forAttempt1 = await h.store.findApprovalForCall(taskId, 1, 'call-stale');
  const forAttempt2 = await h.store.findApprovalForCall(taskId, 2, 'call-stale');
  assert(forAttempt1?.status === 'allowed', '同 attempt 能查到允许的审批');
  assert(forAttempt2 === null, '新 attempt 查不到旧审批');
  h.orchestrator.shutdown();
}

async function testParkAndWake(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} waiting_user 释放租约，决策前不能唤醒]`);
  const h = makeHarness(kind);
  const taskId = await seedRunningTask(h);
  const claimed = await h.store.claimTask(taskId, 'worker-a');
  assert(claimed?.attempt === 1, 'claim 后 attempt=1');

  const approval = await h.store.createApproval({
    taskId,
    attempt: 1,
    kind: 'permission',
    tool: 'bash',
    callId: 'call-wake',
  });

  assert(await h.store.parkForUser(taskId, 'worker-a', 1, 'approval-required'), 'park 成功');
  const parked = await h.store.getTask(taskId);
  assert(parked?.status === 'waiting_user', `状态 waiting_user，实际 ${parked?.status}`);
  assert(parked?.leaseOwner === undefined, '释放了租约');
  assert(parked?.attempt === 1, 'attempt 不变');
  assert(!(await h.store.parkForUser(taskId, 'worker-a', 1, 'again')), '重复 park 失败');

  assert(await h.store.wakeFromUser(taskId, 'worker-b') === null, '还有 pending 审批时不能唤醒');

  await h.store.decideApproval(approval.id, { status: 'denied', decidedBy: 'cli' });
  const woken = await h.store.wakeFromUser(taskId, 'worker-b');
  assert(woken?.status === 'running', `唤醒后 running，实际 ${woken?.status}`);
  assert(woken?.attempt === 1, '唤醒不升 attempt');
  assert(woken?.leaseOwner === 'worker-b', '接管了租约');
  h.orchestrator.shutdown();
}

async function testOrchestratorWaitingUser(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} 编排器：waiting_user -> 决策 -> 恢复同一次 attempt]`);
  const h = makeHarness(kind);
  const task = await h.orchestrator.createTask(h.sessionId, '需要审批的任务');

  const output = await h.orchestrator.run(h.sessionId, '需要审批的任务', task.id);
  assert(output.includes('waiting_user'), `run 返回等待提示，实际 ${output}`);
  assert(h.agent.turns === 1, '执行了一次 turn');

  const waiting = await h.store.getTask(task.id);
  assert(waiting?.status === 'waiting_user', `任务 waiting_user，实际 ${waiting?.status}`);
  assert(waiting?.attempt === 1, 'attempt 保持 1');

  const pending = await h.store.listPendingApprovals(task.id);
  assert(pending.length === 1, '有一条 pending 审批');
  const events = (await h.store.listEvents(task.id)).map(event => event.type);
  assert(events.includes('task-waiting-user'), '有 task-waiting-user 事件');

  // 未决策时 resume 不应唤醒
  await h.orchestrator.resume(task.id);
  assert((await h.store.getTask(task.id))?.status === 'waiting_user', '未决策时保持等待');
  assert(h.agent.turns === 1, '未决策时不再执行 turn');

  // 决策后 resume：唤醒 + 复用同一次 attempt
  assert(await h.store.decideApproval(pending[0].id, {
    status: 'allowed',
    decidedBy: 'cli',
  }), '决策成功');
  const result = await h.orchestrator.resume(task.id);
  assert(result === 'approved and finished', `恢复后返回最终结果，实际 ${result}`);

  const done = await h.store.getTask(task.id);
  assert(done?.status === 'completed', `任务完成，实际 ${done?.status}`);
  assert(done?.attempt === 1, '恢复不升 attempt');
  assert((h.agent.turns as number) === 2, '唤醒后继续执行了一次 turn');
  h.orchestrator.shutdown();
}

async function testRestartFindsPending(): Promise<void> {
  console.log('\n[sqlite 重启后仍能查到 pending approval]');
  const dbPath = join(scratch, `${randomUUID()}.db`);
  const h = makeHarness('sqlite', { dbPath });
  const task = await h.orchestrator.createTask(h.sessionId, '需要审批的任务');
  await h.orchestrator.run(h.sessionId, '需要审批的任务', task.id);
  const pendingBefore = await h.store.listPendingApprovals(task.id);
  assert(pendingBefore.length === 1, '重启前有一条 pending');
  h.storage.close?.();
  h.orchestrator.shutdown();

  const reopened = new SQLiteStorage(dbPath);
  const store = reopened.getTaskStore();
  const taskAfter = await store.getTask(task.id);
  assert(taskAfter?.status === 'waiting_user', '任务状态仍是 waiting_user');
  const pendingAfter = await store.listPendingApprovals(task.id);
  assert(pendingAfter.length === 1, '重启后 pending 审批仍可查询');
  assert(pendingAfter[0].tool === 'bash', '工具名保留');
  assert(pendingAfter[0].callId === 'call_approval_1', 'callId 保留（恢复时复用同一调用）');
  assert(
    (await store.findApprovalForCall(task.id, taskAfter!.attempt, 'call_approval_1'))?.id ===
      pendingAfter[0].id,
    '可按 attempt + callId 命中',
  );
  reopened.close?.();
}

async function testCoordinatorWakesDecidedTask(): Promise<void> {
  console.log('\n[recover 唤醒已决策但未恢复的任务]');
  const h = makeHarness('memory');
  const task = await h.orchestrator.createTask(h.sessionId, '需要审批的任务');
  await h.orchestrator.run(h.sessionId, '需要审批的任务', task.id);
  const pending = await h.store.listPendingApprovals(task.id);
  await h.store.decideApproval(pending[0].id, { status: 'allowed', decidedBy: 'cli' });

  // 模拟进程重启：新 worker 的 recover 应该继续这个任务
  const agent2 = new ApprovalAgent(h.store);
  const restarted = new TaskOrchestrator({
    taskStore: h.store,
    sessionStorage: h.storage,
    workerId: `worker-${randomUUID()}`,
    workspaceRoot: scratch,
    leaseRenewIntervalMs: 60_000,
    createAgent: () => agent2 as unknown as PlainAgent,
  });
  const result = await restarted.recover();
  assert(result.failed === 0, `recover 无失败，failed=${result.failed}`);
  const after = await h.store.getTask(task.id);
  assert(after?.status === 'completed', `任务被唤醒并完成，实际 ${after?.status}`);
  assert(agent2.turns === 1, '新 worker 继续执行了一次 turn');
  assert(after?.attempt === 1, '不升 attempt');
  restarted.shutdown();
  h.orchestrator.shutdown();
}

async function testAskToolUsesPersistedAnswer(kind: 'memory' | 'sqlite'): Promise<void> {
  console.log(`\n[${kind} ask_question 读取已落库的回答]`);
  const h = makeHarness(kind);
  const taskId = await seedRunningTask(h);
  const claimed = await h.store.claimTask(taskId, 'worker-ask');
  assert(claimed, 'claim 成功');
  const callId = 'call-ask-1';
  const questions = [{ question: '选哪个方案？', options: ['方案 A', '方案 B'] }];

  const approval = await h.store.createApproval({
    taskId,
    attempt: claimed.attempt,
    kind: 'question',
    tool: 'ask_question',
    questions,
    callId,
  });
  await h.store.decideApproval(approval.id, {
    status: 'allowed',
    decidedBy: 'cli',
    answer: ['方案 A'],
  });

  const ctx = {
    signal: new AbortController().signal,
    sessionId: h.sessionId,
    taskId,
    toolCallId: callId,
    emitEvent: () => {},
    taskStore: h.store,
  } as unknown as ToolContext;

  const output = await askQuestionTool.handler({ questions }, ctx);
  assert(output.includes('Q: 选哪个方案？'), `回答包含问题，实际 ${output}`);
  assert(output.includes('A: 方案 A'), `回答包含已落库答案，实际 ${output}`);
  h.orchestrator.shutdown();
}

async function main(): Promise<void> {
  try {
    for (const kind of ['memory', 'sqlite'] as const) {
      await testApprovalStoreIdempotent(kind);
      await testExpiredAndStale(kind);
      await testParkAndWake(kind);
      await testOrchestratorWaitingUser(kind);
    }
    await testAskToolUsesPersistedAnswer('memory');
    await testAskToolUsesPersistedAnswer('sqlite');
    await testRestartFindsPending();
    await testCoordinatorWakesDecidedTask();
    console.log('\n✅ 全部 P3-C 审批测试通过');
  } catch (err) {
    console.error('\n❌ 测试失败:', err);
    process.exitCode = 1;
  }
}

void main();
