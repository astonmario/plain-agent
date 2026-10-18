/**
 * BackgroundJobService：落库、注入、重启补队列、预算、销毁
 */

import { BackgroundJobService } from '../src/jobs/service';
import { MemoryStorage } from '../src/storage/memory';
import type { AgentEvent } from '../src/types';
import type { BashJob, JobRegistry } from '../src/tools/jobs';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

class FakeRegistry {
  private listeners = new Set<(job: BashJob) => void>();
  killOnExit = true;
  killAllCalls = 0;

  onDone(listener: (job: BashJob) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(job: BashJob): void {
    for (const listener of this.listeners) listener(job);
  }

  setKillOnExit(enable: boolean): void {
    this.killOnExit = enable;
  }

  killAll(): void {
    this.killAllCalls++;
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}

function makeJob(id: string, output: string, exitCode: number | null = 0): BashJob {
  return {
    id,
    command: 'pnpm test',
    intent: '跑测试',
    output,
    truncated: false,
    done: true,
    exitCode,
    startedAt: Date.now() - 10,
    finishedAt: Date.now(),
    pid: undefined,
  };
}

async function testCompletionFlow() {
  const storage = new MemoryStorage();
  const registry = new FakeRegistry();
  const events: AgentEvent[] = [];
  const sessionId = 'job-service-1';
  await storage.createSession(sessionId, 'test');

  const service = new BackgroundJobService({
    sessionId,
    storage,
    registry: registry as unknown as JobRegistry,
    emitEvent: (event) => events.push(event),
  });

  registry.emit(makeJob('job-1', 'all tests passed'));
  await tick();

  const saved = await storage.loadPendingJobs(sessionId);
  assert(saved.length === 1 && saved[0].id === 'job-1', '任务完成应立即落库');
  assert(service.pendingCount === 1, '任务完成应进入待注入队列');

  const prompt = service.drainPromptPrefix('继续');
  assert(prompt.includes('job_id=job-1'), '注入应包含 job id');
  assert(prompt.includes('all tests passed'), '注入应包含输出');
  assert(prompt.endsWith('用户新任务：继续'), '注入应是用户任务前缀');

  await tick();
  assert((await storage.loadPendingJobs(sessionId)).length === 0, '注入后应标记 consumed');
  assert((service.pendingCount as number) === 0, '注入后队列应清空');
}

async function testRecoverPending() {
  const storage = new MemoryStorage();
  const registry = new FakeRegistry();
  const events: AgentEvent[] = [];
  const sessionId = 'job-service-2';
  await storage.createSession(sessionId, 'test');

  await storage.saveJob(sessionId, {
    id: 'job-restart',
    command: 'pnpm build',
    status: 'error',
    exitCode: 1,
    output: 'build failed',
    truncated: false,
    startedAt: Date.now() - 100,
    finishedAt: Date.now(),
    consumedAt: null,
  });

  const service = new BackgroundJobService({
    sessionId,
    storage,
    registry: registry as unknown as JobRegistry,
    emitEvent: (event) => events.push(event),
  });

  const recovered = await service.recoverPending();
  assert(recovered === 1, '重启后应恢复 1 条待注入结果');
  assert(service.pendingCount === 1, '恢复结果应进入队列');
  assert(events.some((event) => event.type === 'thinking'), '恢复后应发出提示事件');

  const again = await service.recoverPending();
  assert(again === 0, '重复恢复不应重复入队');

  const prompt = service.drainPromptPrefix('继续构建');
  assert(prompt.includes('job_id=job-restart'), '恢复结果应被注入');
  assert(prompt.includes('失败（exit code 1）'), '恢复结果应保留失败状态');
}

async function testInjectionBudget() {
  const storage = new MemoryStorage();
  const registry = new FakeRegistry();
  const sessionId = 'job-service-3';
  await storage.createSession(sessionId, 'test');

  const service = new BackgroundJobService({
    sessionId,
    storage,
    registry: registry as unknown as JobRegistry,
  });

  for (let i = 0; i < 5; i++) {
    registry.emit(makeJob(`job-big-${i}`, 'x'.repeat(5_000)));
  }
  await tick();

  const prompt = service.drainPromptPrefix('继续');
  assert(prompt.includes('输出过长已截断'), '单条超长结果应被截断');
  assert(prompt.includes('job_output'), '截断后应给出 job_output 指针');
  assert(prompt.includes('未展开'), '超出总量预算时应降级为指针');
  assert(prompt.length < 12_000, '注入总长度应受预算约束');
}

async function testDestroy() {
  const registry = new FakeRegistry();
  const service = new BackgroundJobService({
    sessionId: 'job-service-4',
    registry: registry as unknown as JobRegistry,
  });

  service.setKillOnExit(false);
  assert(registry.killOnExit === false, 'setKillOnExit 应透传到 registry');
  assert(registry.listenerCount() === 1, '构造时应订阅 onDone');

  service.destroy();
  assert(registry.killAllCalls === 1, 'destroy 应终止后台任务');
  assert(registry.listenerCount() === 0, 'destroy 应退订 onDone');

  registry.emit(makeJob('job-after-destroy', 'output'));
  await tick();
  assert(service.pendingCount === 0, '销毁后不应再接收结果');
}

async function main() {
  await testCompletionFlow();
  await testRecoverPending();
  await testInjectionBudget();
  await testDestroy();
  console.log('✅ BackgroundJobService 测试通过');
}

main().catch((error) => {
  console.error('❌ BackgroundJobService 测试失败:', error);
  process.exit(1);
});
