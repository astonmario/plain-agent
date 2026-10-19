/**
 * AgentManager —— HTTP 适配器对 RuntimeHost 的薄封装
 *
 * 会话/事件/排队/历史等共享逻辑都在 domain 的 RuntimeHost 里；
 * 这里只保留 SSE 语义需要的类型（StreamFrame / TERMINAL_EVENTS）。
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

  constructor(deps: ManagerDeps) {
    this.host = new RuntimeHost({
      storage: deps.storage,
      createAgent: deps.createAgent,
    });
  }

  has(sessionId: string): boolean {
    return this.host.has(sessionId);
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
