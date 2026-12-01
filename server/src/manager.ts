/**
 * AgentManager —— HTTP 适配器对 RuntimeHost 的薄封装
 *
 * 会话/事件/排队/历史等共享逻辑都在 domain 的 RuntimeHost 里；
 * 这里只保留 SSE 语义需要的类型（StreamFrame / TERMINAL_EVENTS）。
 *
 * 运行语义（实现位于 RuntimeHost）：
 * - agent 不随任务结束销毁，常驻管理；
 * - 每个会话一份累积事件历史，seq 即数组下标，断线重连按 since 重放；
 * - 事件先入历史再广播给订阅者，重放与订阅之间无 await 不漏帧；
 * - 运行中再收到任务进队列，前一个任务结束自动执行下一个。
 *
 * ⚠️ 长任务（P3）状态机**没有**接入这里：
 * - Server 目前只有会话级内存队列，进程重启不恢复任务；
 * - 没有 tasks/* HTTP 端点，也没有任务 SSE 事件流；
 * - 共享的 TaskStore / TaskOrchestrator 在 domain 层已就绪，Server 只缺适配层。
 * 详见 docs/long-task-persistence-next-plan.md §17（未做，明确延期）。
 */

import type { AgentEvent, SessionStorage } from '@plain-agent/domain';
import { RuntimeHost, submitInteractionAnswer } from '@plain-agent/domain';
import type { AgentRuntime } from '@plain-agent/domain';

/** SSE 帧：seq 为会话累积事件历史下标，客户端用 since=seq 断线续传 */
export interface StreamFrame {
  seq: number;
  event: AgentEvent;
}

/** 运行终态：流收到这些事件后关闭 */
export const TERMINAL_EVENTS = new Set(['done', 'task-end', 'error', 'stopped']);

export interface ManagerDeps {
  storage: SessionStorage;
  createAgent: (sessionId: string) => AgentRuntime;
}

export class AgentManager {
  private readonly host: RuntimeHost;

  constructor(private readonly deps: ManagerDeps) {
    this.host = new RuntimeHost({
      storage: deps.storage,
      createAgent: deps.createAgent,
    });
  }

  has(sessionId: string): boolean {
    return this.host.has(sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.host.isRunning(sessionId);
  }

  /**
   * 确保会话在进程内已实例化，返回当前事件水位。
   *
   * 为什么需要它：`/stream` 在会话未实例化时返回 404（agent 还不存在），
   * 而远程客户端会在"还没发第一条消息"时就先挂上事件流。所以先 ensure 再订阅。
   * 会话正在运行时不做 loadHistory —— 那会把内存里的在跑状态覆盖掉。
   */
  async ensure(sessionId: string): Promise<number> {
    const agent = this.host.getOrCreateAgent(sessionId);
    if (!this.host.isRunning(sessionId)) {
      await agent.loadHistory?.();
    }
    return this.host.frames(sessionId).length;
  }

  /**
   * 乐观并发检查：别的进程（CLI / 桌面）改过这个会话就返回 'stale'。
   *
   * 远程层与本地 CLI 共用同一个 SQLite，双方各自持有一份内存历史。
   *
   * 判据只取一个方向：**磁盘比内存多**才说明有人在我们加载之后写过盘。
   * 反过来（内存比磁盘多）是正常的 —— 本轮消息还没落盘、或者嵌入方用的是
   * 非持久化 agent。运行中的会话直接跳过：此时差异必然存在，而且排队语义由
   * RuntimeHost 负责，不该在这里拦。
   *
   * best-effort：检查与写入之间仍有窗口，但能挡住绝大多数误覆盖。
   */
  async guardExternalWrite(sessionId: string): Promise<'ok' | 'stale'> {
    if (this.host.isRunning(sessionId)) return 'ok';

    const agent = this.host.getAgent(sessionId);
    if (!agent) return 'ok';

    const count = (messages: Array<{ role: string }>) =>
      messages.filter((message) => message.role !== 'system').length;

    const onDisk = count(await this.deps.storage.loadMessages(sessionId));
    const inMemory = count(agent.getMessages(true));
    return onDisk > inMemory ? 'stale' : 'ok';
  }

  frames(sessionId: string): StreamFrame[] {
    return this.host.frames(sessionId);
  }

  run(sessionId: string, task: string): { status: 'started' | 'queued'; startSeq: number } {
    return this.host.run(sessionId, task);
  }

  subscribe(
    sessionId: string,
    fn: (frame: StreamFrame) => void,
  ): (() => void) | null {
    return this.host.subscribe(sessionId, fn);
  }

  stop(sessionId: string): boolean {
    const existed = this.host.has(sessionId);
    this.host.stop(sessionId);
    return existed;
  }

  async compact(sessionId: string): Promise<boolean> {
    return this.host.compact(sessionId);
  }

  /** ask_question 答案提交：domain 进程内挂起注册表直接唤醒 */
  interact(interactionId: string, answers: string[]): void {
    submitInteractionAnswer(interactionId, answers);
  }

  messages(sessionId: string): Promise<{ role: string; content?: unknown }[]> {
    return this.host.messages(sessionId);
  }

  runningSessions(): string[] {
    return this.host.runningSessions();
  }

  queuedTasks(sessionId: string): string[] {
    return this.host.queuedTasks(sessionId);
  }

  destroy(sessionId: string): boolean {
    return this.host.releaseSession(sessionId);
  }
}
