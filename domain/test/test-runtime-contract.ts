/**
 * P0 契约测试：冻结 RuntimeHost（适配器唯一依赖的运行时入口）
 *
 * 目标不是重测 PlainAgent 的模型行为，而是钉住「适配器看到的契约」：
 * 会话生命周期、提交语义（严格 vs 排队）、帧历史与 seq、订阅、停止、
 * 历史读取/压缩、工作区绑定。CLI / Server / Desktop 都只应通过这些方法工作，
 * 后续重构（调度、观测接入）若破坏行为，会在这里先红。
 *
 * 运行：pnpm --filter @plain-agent/domain test:contract
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStorage } from '../src';
import { RuntimeHost } from '../src/runtime/host';
import type { AgentRuntime } from '../src/runtime/types';
import type { AgentEvent, ChatMessage } from '../src/types';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = ''): void {
  if (cond) {
    pass++;
    console.log(`  ok  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name} ${extra}`);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

/** 契约测试用的最小 agent：只按 Runtime 接口发事件 */
class FakeAgent extends EventEmitter {
  readonly traceId = 'trace-contract';
  submitted: Array<{ task: string; taskId?: string }> = [];
  cancelled: Array<string | undefined> = [];
  destroyed = false;
  compressed = false;
  messages: ChatMessage[] = [{ role: 'user', content: 'hi' }];
  /** 挂在这里可以让任务停在运行中，用于排队/停止断言 */
  gate: Promise<void> | null = null;

  async submit(task: string, taskId?: string): Promise<string> {
    this.submitted.push({ task, taskId });
    this.emit('event', {
      type: 'task-start',
      taskId: taskId ?? 'task-1',
      task,
      timestamp: Date.now(),
    } as AgentEvent);
    if (this.gate) await this.gate;
    this.emit('event', {
      type: 'task-end',
      taskId: taskId ?? 'task-1',
      timestamp: Date.now(),
    } as AgentEvent);
    return `echo:${task}`;
  }

  cancel(taskId?: string): void {
    this.cancelled.push(taskId);
  }

  getMessages(): ChatMessage[] {
    return this.messages;
  }

  getRunningTasks(): string[] {
    return [];
  }

  async loadHistory(): Promise<number> {
    return this.messages.length;
  }

  async compressHistory(): Promise<void> {
    this.compressed = true;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

(async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pa-contract-'));
  const storage = new MemoryStorage();
  const agents = new Map<string, FakeAgent>();
  const cancelCalls: Array<{ sessionId: string; taskId?: string }> = [];

  const host = new RuntimeHost({
    storage,
    defaultWorkspace: () => workspace,
    createAgent: (sessionId) => {
      const agent = new FakeAgent();
      agents.set(sessionId, agent);
      return agent as unknown as AgentRuntime;
    },
    cancelTask: (sessionId, taskId) => {
      cancelCalls.push({ sessionId, taskId });
    },
  });

  // ---- API 面：适配器依赖的方法必须存在 ----
  console.log('\n[API 面]');
  const surface = [
    'listSessions', 'createSession', 'switchSession', 'renameSession', 'deleteSession', 'releaseSession',
    'getSessionId', 'getAgent', 'getOrCreateAgent', 'ensureSession', 'sessionIds',
    'resetAgents', 'destroyIdle', 'submit', 'run', 'stop', 'getRunningTasks',
    'runningSessions', 'queuedTasks', 'isRunning', 'onEvent', 'subscribe', 'frames',
    'has', 'messages', 'compact', 'getWorkspace', 'setWorkspace', 'clearWorkspace', 'dispatch',
  ];
  const missing = surface.filter((name) => typeof (host as unknown as Record<string, unknown>)[name] !== 'function');
  check('RuntimeHost 契约方法齐全', missing.length === 0, missing.join(','));

  // ---- 会话生命周期 ----
  console.log('\n[会话]');
  const session = await host.createSession('契约会话');
  check('创建会话并成为当前会话', host.getSessionId() === session.id && host.has(session.id));
  check('新建会话不自动绑定工作区', host.getWorkspace() === null);
  await host.switchSession(session.id);
  check('切换会话应用默认工作区', host.getWorkspace()?.path === workspace, JSON.stringify(host.getWorkspace()));

  const sessions = await host.listSessions();
  check(
    '默认工作区在列表中归一化为空',
    sessions.length === 1 && sessions[0].workspace === undefined,
    JSON.stringify(sessions),
  );

  await host.renameSession(session.id, '改名后');
  const renamed = (await storage.listSessions()).find((item) => item.id === session.id);
  check('重命名落库', renamed?.title === '改名后');

  const explicitWorkspace = mkdtempSync(join(tmpdir(), 'pa-contract-ws-'));
  await host.setWorkspace(explicitWorkspace);
  check('显式工作区覆盖默认值', host.getWorkspace()?.path === explicitWorkspace);
  const bound = await storage.getSessionWorkspace(session.id);
  check('工作区绑定落库', bound === explicitWorkspace, String(bound));

  await host.clearWorkspace();
  check('清除工作区回落到默认值', host.getWorkspace()?.path === workspace);

  // ---- 提交与帧历史 ----
  console.log('\n[提交与帧历史]');
  const globalEvents: AgentEvent[] = [];
  const offGlobal = host.onEvent((payload) => globalEvents.push(payload.event));
  const liveFrames: number[] = [];

  const startSeq = host.frames(session.id).length;
  const first = host.run(session.id, 'hello');
  check('run 返回 started 与事件水位', first.status === 'started' && first.startSeq === startSeq);

  await waitFor(() => !host.isRunning(session.id));
  const frames = host.frames(session.id);
  const seqs = frames.map((frame) => frame.seq);
  check(
    '帧 seq 从 0 连续',
    seqs.every((seq, index) => seq === index),
    seqs.join(','),
  );
  check(
    '帧包含 task-start 与 task-end',
    frames.some((frame) => frame.event.type === 'task-start') &&
      frames.some((frame) => frame.event.type === 'task-end'),
    frames.map((frame) => frame.event.type).join(','),
  );
  check('全局监听收到同一批事件', globalEvents.length === frames.length, `${globalEvents.length}/${frames.length}`);
  check('agent 收到任务', agents.get(session.id)?.submitted[0]?.task === 'hello');

  const unsub = host.subscribe(session.id, (frame) => liveFrames.push(frame.seq));
  check('已有会话可订阅', typeof unsub === 'function');
  check('未知会话订阅返回 null', host.subscribe('not-exist', () => {}) === null);

  host.run(session.id, 'second');
  await waitFor(() => !host.isRunning(session.id));
  check('订阅收到 live 帧', liveFrames.length > 0, liveFrames.join(','));
  unsub?.();
  const beforeUnsub = liveFrames.length;
  host.run(session.id, 'third');
  await waitFor(() => !host.isRunning(session.id));
  check('退订后不再收到帧', liveFrames.length === beforeUnsub, `${liveFrames.length}/${beforeUnsub}`);

  // ---- 并发语义 ----
  console.log('\n[并发语义]');
  const gate = deferred();
  const blockingAgent = agents.get(session.id) as FakeAgent;
  blockingAgent.gate = gate.promise;

  const running = host.run(session.id, 'blocking');
  check('第一个任务立即开始', running.status === 'started');
  await waitFor(() => host.isRunning(session.id));

  const queued = host.run(session.id, 'queued-task');
  check('运行中再提交进入队列', queued.status === 'queued');
  check('排队任务可查询', host.queuedTasks(session.id).join(',') === 'queued-task');
  check('运行中会话在 runningSessions 里', host.runningSessions().includes(session.id));

  let strictThrew = false;
  try {
    await host.submit(session.id, 'strict');
  } catch {
    strictThrew = true;
  }
  check('submit 在运行中抛错（严格模式）', strictThrew);

  gate.resolve();
  await waitFor(() => !host.isRunning(session.id) && host.queuedTasks(session.id).length === 0, 3000);
  check(
    '队列任务在上一任务结束后自动执行',
    blockingAgent.submitted.some((item) => item.task === 'queued-task'),
    blockingAgent.submitted.map((item) => item.task).join(','),
  );
  blockingAgent.gate = null;

  // ---- 停止 ----
  console.log('\n[停止]');
  const stopGate = deferred();
  blockingAgent.gate = stopGate.promise;
  host.run(session.id, 'long-task');
  await waitFor(() => host.isRunning(session.id));
  host.stop(session.id);
  check('stop 调用 agent.cancel', blockingAgent.cancelled.length > 0);
  check(
    'stop 通知执行器取消',
    cancelCalls.some((call) => call.sessionId === session.id && call.taskId === undefined),
    JSON.stringify(cancelCalls),
  );
  check('stop 清空队列', host.queuedTasks(session.id).length === 0);
  stopGate.resolve();

  // ---- runTask 注入 ----
  console.log('\n[runTask 注入]');
  const customHost = new RuntimeHost({
    storage: new MemoryStorage(),
    createAgent: (sessionId) => agents.get(sessionId) ?? (new FakeAgent() as unknown as AgentRuntime),
    runTask: async (_sessionId, task) => `custom:${task}`,
  });
  const customSession = await customHost.createSession('custom');
  const customResult = await customHost.submit(customSession.id, 'via-runTask');
  check('runTask 覆盖默认执行路径', customResult === 'custom:via-runTask', customResult);

  // ---- 历史与压缩 ----
  console.log('\n[历史]');
  const messages = await host.messages(session.id);
  check('messages 读当前 agent 历史', messages.length === 1 && messages[0].role === 'user');
  const compacted = await host.compact(session.id);
  check('compact 调用 compressHistory', compacted && (agents.get(session.id) as FakeAgent).compressed);

  const storageOnly = await host.messages('session-without-agent');
  check('无 agent 时回退存储（空即空数组）', Array.isArray(storageOnly) && storageOnly.length === 0);

  // ---- 生命周期 ----
  console.log('\n[生命周期]');
  await host.deleteSession(session.id);
  check('删除会话同时释放实例', !host.has(session.id));
  check('删除会话落库', (await storage.listSessions()).every((item) => item.id !== session.id));
  check('实例已销毁', (agents.get(session.id) as FakeAgent).destroyed);

  const destroyId = (await host.createSession('可销毁')).id;
  host.destroyIdle();
  check('destroyIdle 释放空闲会话实例', !host.has(destroyId));

  offGlobal();
  host.destroy();

  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(explicitWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
