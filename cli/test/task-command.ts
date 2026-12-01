/**
 * CLI task 子命令回归：只读命令的输出、ID 前缀解析、cancel 行为。
 * 用 MemoryStorage，不依赖 API Key / 真实任务库。
 */

import { MemoryStorage } from '@plain-agent/domain';
import type { TaskOrchestrator, TaskStore } from '@plain-agent/domain';
import { handleTaskCommand } from '../src/commands/task';
import type { TaskCommandDeps } from '../src/commands/task';

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string): void {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}`);
  }
}

/** 捕获 console.log / console.error，返回输出文本与还原函数 */
function capture(): { output: () => string; restore: () => void } {
  const chunks: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const push = (...args: unknown[]) => {
    chunks.push(args.map(arg => (typeof arg === 'string' ? arg : String(arg))).join(' '));
  };
  console.log = push;
  console.error = push;
  return {
    output: () => chunks.join('\n'),
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

async function withCapture(run: () => Promise<void>): Promise<string> {
  const cap = capture();
  try {
    await run();
  } finally {
    cap.restore();
  }
  return cap.output();
}

function makeDeps(store: TaskStore): TaskCommandDeps {
  const orchestrator = {
    resume: async () => '',
    cancel: async (taskId: string) => store.updateTaskStatus(taskId, 'cancelled', { error: 'Task cancelled' }),
    shutdown: () => {},
  } as unknown as TaskOrchestrator;
  return {
    taskStore: store,
    createOrchestrator: () => orchestrator,
    dbPath: 'memory://demo.db',
  };
}

async function seed(store: TaskStore, sessionId: string): Promise<Record<string, string>> {
  const now = Date.now();
  const make = (prompt: string) => {
    const id = `${prompt.replace(/\W/g, '').slice(0, 6)}${Math.random().toString(16).slice(2, 6)}`.padEnd(8, '0');
    return { id, prompt };
  };

  const done = make('done task');
  await store.createTask({
    id: done.id, rootId: done.id, sessionId, prompt: done.prompt,
    status: 'queued', attempt: 0, maxAttempts: 2, createdAt: now, updatedAt: now,
  });
  await store.updateTask(done.id, {
    status: 'completed', attempt: 1, resultSummary: 'ok',
    startedAt: now, finishedAt: now, updatedAt: now,
  });

  const waiting = make('wait task');
  await store.createTask({
    id: waiting.id, rootId: waiting.id, sessionId, prompt: waiting.prompt,
    status: 'queued', attempt: 0, maxAttempts: 2, createdAt: now, updatedAt: now,
  });
  await store.updateTask(waiting.id, { status: 'running', attempt: 1, startedAt: now });
  const proc = await store.createProcess({
    taskId: waiting.id,
    attempt: 1,
    callId: 'call_wait',
    command: 'sleep 30',
    cwd: process.cwd(),
  });
  await store.markProcessRunning(proc.id, 4321);
  await store.updateTask(waiting.id, {
    status: 'waiting_process', leaseOwner: undefined, leaseUntil: undefined, updatedAt: now,
  });

  const blocked = make('block task');
  await store.createTask({
    id: blocked.id, rootId: blocked.id, sessionId, prompt: blocked.prompt,
    status: 'queued', attempt: 0, maxAttempts: 2, createdAt: now, updatedAt: now,
  });
  await store.updateTask(blocked.id, {
    status: 'blocked', attempt: 1, error: 'process-state-unknown: call_x:pid-missing', updatedAt: now,
  });

  const running = make('run task');
  await store.createTask({
    id: running.id, rootId: running.id, sessionId, prompt: running.prompt,
    status: 'queued', attempt: 0, maxAttempts: 2, createdAt: now, updatedAt: now,
  });
  await store.updateTask(running.id, {
    status: 'running', attempt: 1, leaseOwner: 'cli-test',
    leaseUntil: now + 60_000, startedAt: now, updatedAt: now,
  });

  return { done: done.id, waiting: waiting.id, blocked: blocked.id, running: running.id };
}

async function main(): Promise<void> {
  const storage = new MemoryStorage();
  const store = storage.getTaskStore();
  const sessionId = 'test-session-task-cmd';
  await storage.createSession(sessionId, 'task cmd test');
  const ids = await seed(store, sessionId);
  const deps = makeDeps(store);

  console.log('\n[task help]');
  const help = await withCapture(() => handleTaskCommand(['help'], deps));
  assert(help.includes('task list'), '帮助列出 list 命令');
  assert(help.includes('waiting_process'), '帮助解释 waiting_process 状态');
  assert(help.includes('memory://demo.db'), '帮助显示任务库路径');

  console.log('\n[task list]');
  const list = await withCapture(() => handleTaskCommand(['list'], deps));
  assert(list.includes('共 4 个任务'), '列出 4 个任务');
  assert(list.includes(ids.done.slice(0, 8)), '包含 completed 任务');
  assert(list.includes('waiting_process'), '展示 waiting_process');
  assert(list.includes('1 运行'), '展示运行中的进程数');
  assert(list.includes('process-state-unknown'), 'blocked 任务展示原因');
  assert(list.includes('✅ completed'), '状态带图标');

  console.log('\n[task list --status]');
  const filtered = await withCapture(() => handleTaskCommand(['list', '--status', 'blocked'], deps));
  assert(filtered.includes('共 1 个任务'), '状态过滤生效');
  assert(!filtered.includes(ids.done.slice(0, 8)), '过滤掉了其他状态');

  console.log('\n[task list --json]');
  const jsonOutput = await withCapture(() => handleTaskCommand(['list', '--json'], deps));
  const parsed = JSON.parse(jsonOutput) as Array<{ status: string }>;
  assert(Array.isArray(parsed) && parsed.length === 4, 'JSON 输出可解析且条数正确');

  console.log('\n[task status 前缀解析]');
  const detail = await withCapture(() => handleTaskCommand(['status', ids.waiting.slice(0, 6)], deps));
  assert(detail.includes('状态    : waiting_process'), '短 ID 前缀能解析到任务');
  assert(detail.includes('call_wait'), '展示后台进程 callId');
  assert(detail.includes('sleep 30'), '展示进程命令');
  assert(detail.includes('没有验证记录'), '无验证时给出说明');

  console.log('\n[task status 找不到]');
  const previousExit = process.exitCode;
  process.exitCode = 0;
  const missing = await withCapture(() => handleTaskCommand(['status', 'ffffffff'], deps));
  assert(missing.includes('找不到任务'), '未知 ID 给出提示');
  assert(process.exitCode === 1, '未知 ID 设置非零退出码');
  process.exitCode = previousExit;

  console.log('\n[task cancel]');
  const cancel = await withCapture(() => handleTaskCommand(['cancel', ids.running.slice(0, 8)], deps));
  assert(cancel.includes('已取消'), 'cancel 输出成功信息');
  const afterCancel = await store.getTask(ids.running);
  assert(afterCancel?.status === 'cancelled', `任务状态为 cancelled，实际 ${afterCancel?.status}`);

  console.log('\n[task cancel 终态任务]');
  const cancelAgain = await withCapture(() => handleTaskCommand(['cancel', ids.done.slice(0, 8)], deps));
  assert(cancelAgain.includes('未取消'), '终态任务不会被重复取消');

  console.log('\n[task 未知子命令]');
  process.exitCode = 0;
  const unknown = await withCapture(() => handleTaskCommand(['nope'], deps));
  assert(unknown.includes('未知子命令'), '未知子命令给出提示');
  assert(process.exitCode === 1, '未知子命令设置非零退出码');
  process.exitCode = previousExit;

  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  if (failed > 0) process.exitCode = 1;
}

void main();
