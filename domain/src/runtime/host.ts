/**
 * RuntimeHost —— 适配器共享的宿主层
 *
 * 把 CLI / Server / Desktop 各自重复的宿主逻辑收口到这里：
 *  - 会话生命周期（列表/创建/切换/重命名/删除）
 *  - 每个会话一个 AgentRuntime 实例与事件路由（含 SSE 需要的 seq 帧历史）
 *  - 工作区绑定（会话级持久化 + 默认工作区归一化）
 *  - 提交/停止/排队与运行状态
 *  - 历史消息/压缩
 *
 * 适配器只负责传输与渲染；LLM/MCP/技能等环境装配通过 createAgent 注入。
 */

import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentEvent, Session, SessionStorage } from '../types';
import type { AgentRuntime } from './types';
import { newTraceId } from './trace';

export interface StreamFrame {
  seq: number;
  event: AgentEvent;
}

/** 排队中的任务：traceId 与任务一起排队，否则重放时无法还原当时的 trace */
interface QueuedTask {
  task: string;
  traceId: string;
}

export interface RuntimeEvent {
  sessionId: string;
  event: AgentEvent;
}

export interface RuntimeHostOptions {
  storage: SessionStorage;
  /** 由适配器注入：如何按会话创建 agent（LLM/MCP/技能/提示词各不相同） */
  createAgent: (sessionId: string) => AgentRuntime;
  /** 会话未绑定工作区时使用的默认目录；不传则 host 不做工作区管理 */
  defaultWorkspace?: () => string;
  /** 自定义任务执行（桌面/CLI 走 TaskOrchestrator）；不传直接 agent.submit */
  runTask?: (
    sessionId: string,
    task: string,
    taskId: string | undefined,
    agent: AgentRuntime,
    traceId?: string,
  ) => Promise<string>;
  /** 取消任务时同步通知执行器（orchestrator.cancel / cancelSession） */
  cancelTask?: (sessionId: string, taskId?: string) => Promise<void> | void;
}

interface Entry {
  agent: AgentRuntime;
  frames: StreamFrame[];
  subscribers: Set<(frame: StreamFrame) => void>;
}

export class RuntimeHost {
  private readonly entries = new Map<string, Entry>();
  private readonly globalListeners = new Set<(event: RuntimeEvent) => void>();
  private readonly running = new Map<string, boolean>();
  private readonly queues = new Map<string, QueuedTask[]>();
  private currentSessionId: string | null = null;
  private workspace: { path: string; name: string } | null = null;
  /** 当前工作区是否由用户显式选择（false = 默认工作区） */
  private workspaceExplicit = false;

  constructor(private readonly options: RuntimeHostOptions) {}

  // ============ 会话 ============

  async listSessions(): Promise<Session[]> {
    const sessions = await this.options.storage.listSessions();
    const def = this.defaultWorkspace();
    if (!def) return sessions;
    return sessions.map((session) =>
      session.workspace === def ? { ...session, workspace: undefined } : session,
    );
  }

  async createSession(title: string): Promise<Session> {
    const sessionId = randomUUID();
    this.ensureEntry(sessionId);
    const workspace = this.workspaceExplicit ? this.workspace?.path : undefined;
    await this.options.storage.createSession(sessionId, title, workspace);
    this.currentSessionId = sessionId;
    return {
      id: sessionId,
      title,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'active',
      ...(workspace ? { workspace } : {}),
    };
  }

  /** 切换到指定会话：恢复会话级工作区并加载历史，返回加载的消息数 */
  async switchSession(sessionId: string): Promise<number> {
    const entry = this.ensureEntry(sessionId);
    await this.restoreWorkspace(sessionId);
    this.currentSessionId = sessionId;
    return entry.agent.loadHistory ? entry.agent.loadHistory() : 0;
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.options.storage.renameSession(sessionId, title);
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.releaseSession(sessionId);
    await this.options.storage.deleteSession(sessionId);
  }

  /** 只释放进程内实例，不删除持久化数据（HTTP DELETE 路由自行删库） */
  releaseSession(sessionId: string): boolean {
    this.stop(sessionId);
    const entry = this.entries.get(sessionId);
    if (!entry) return false;
    entry.agent.destroy();
    this.entries.delete(sessionId);
    this.running.delete(sessionId);
    this.queues.delete(sessionId);
    if (this.currentSessionId === sessionId) this.currentSessionId = null;
    return true;
  }

  getSessionId(): string | null {
    return this.currentSessionId;
  }

  getAgent(sessionId?: string): AgentRuntime | null {
    const id = sessionId ?? this.currentSessionId;
    if (!id) return null;
    return this.entries.get(id)?.agent ?? null;
  }

  /** 取或创建指定会话的 agent（执行器恢复任务时用） */
  getOrCreateAgent(sessionId: string): AgentRuntime {
    return this.ensureEntry(sessionId).agent;
  }

  /**
   * 确保存在当前会话（无则创建并异步落库），返回会话 ID。
   * 供 IPC 在 UI 尚未显式建会话时兜底。
   */
  ensureSession(): string {
    if (this.currentSessionId) return this.currentSessionId;
    const sessionId = randomUUID();
    this.ensureEntry(sessionId);
    this.currentSessionId = sessionId;
    const workspace = this.workspaceExplicit ? this.workspace?.path : undefined;
    void this.options.storage.createSession(sessionId, '新会话', workspace).catch((error) => {
      console.error('创建会话失败:', error);
    });
    return sessionId;
  }

  /** 当前进程内已实例化的会话 ID */
  sessionIds(): string[] {
    return [...this.entries.keys()];
  }

  /** 重建所有 agent（配置变化后调用）；保留会话 ID 与持久化数据 */
  resetAgents(): void {
    for (const entry of this.entries.values()) entry.agent.destroy();
    this.entries.clear();
    this.running.clear();
    this.queues.clear();
  }

  /** 只销毁空闲 agent，运行中的保留到任务结束（应用退出兜底） */
  destroyIdle(): void {
    for (const [sessionId, entry] of this.entries) {
      if (entry.agent.getRunningTasks().length === 0) {
        entry.agent.destroy();
        this.entries.delete(sessionId);
      }
    }
  }

  // ============ 任务 ============

  /**
   * 提交任务（严格模式：同一会话已有任务时抛错）。
   * 桌面端用这个语义，避免共享上下文被并发污染。
   */
  async submit(sessionId: string, task: string, taskId?: string): Promise<string> {
    if (this.isRunning(sessionId)) {
      throw new Error('该会话已有任务在运行，请等待完成或先停止');
    }
    return this.execute(sessionId, task, taskId);
  }

  /**
   * 入队式提交（服务器语义）：运行中则排队，返回本次 run 的事件水位。
   * traceId 可由上游（HTTP traceparent）注入；缺省时本次提交自己生成一条。
   */
  run(
    sessionId: string,
    task: string,
    traceId?: string,
  ): { status: 'started' | 'queued'; startSeq: number; traceId: string } {
    const entry = this.ensureEntry(sessionId);
    const startSeq = entry.frames.length;
    const effectiveTraceId = traceId ?? newTraceId();
    if (this.isRunning(sessionId)) {
      const queue = this.queues.get(sessionId) ?? [];
      queue.push({ task, traceId: effectiveTraceId });
      this.queues.set(sessionId, queue);
      return { status: 'queued', startSeq, traceId: effectiveTraceId };
    }
    void this.execute(sessionId, task, undefined, effectiveTraceId).catch((error) =>
      this.recordError(sessionId, error),
    );
    return { status: 'started', startSeq, traceId: effectiveTraceId };
  }

  /** 停止：sessionId 为空时停止所有会话 */
  stop(sessionId?: string, taskId?: string): void {
    const ids = sessionId ? [sessionId] : [...this.entries.keys()];
    for (const id of ids) {
      this.queues.delete(id);
      const entry = this.entries.get(id);
      entry?.agent.cancel(taskId);
      void this.options.cancelTask?.(id, taskId);
    }
  }

  getRunningTasks(sessionId?: string): string[] {
    const id = sessionId ?? this.currentSessionId;
    const agent = id ? this.entries.get(id)?.agent : null;
    return agent ? agent.getRunningTasks() : [];
  }

  runningSessions(): string[] {
    return [...this.running.entries()].filter(([, running]) => running).map(([id]) => id);
  }

  queuedTasks(sessionId: string): string[] {
    return this.queues.get(sessionId)?.map((item) => item.task) ?? [];
  }

  isRunning(sessionId: string): boolean {
    return this.running.get(sessionId) === true;
  }

  // ============ 事件 ============

  /** 全局事件：适配器按 sessionId 路由到 IPC / SSE / 终端 */
  onEvent(listener: (event: RuntimeEvent) => void): () => void {
    this.globalListeners.add(listener);
    return () => this.globalListeners.delete(listener);
  }

  /** 单会话 live 帧订阅；会话未初始化时返回 null */
  subscribe(sessionId: string, listener: (frame: StreamFrame) => void): (() => void) | null {
    const entry = this.entries.get(sessionId);
    if (!entry) return null;
    entry.subscribers.add(listener);
    return () => entry.subscribers.delete(listener);
  }

  frames(sessionId: string): StreamFrame[] {
    return this.entries.get(sessionId)?.frames.slice() ?? [];
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  // ============ 历史 ============

  async messages(sessionId: string): Promise<{ role: string; content?: unknown }[]> {
    const entry = this.entries.get(sessionId);
    if (entry) return entry.agent.getMessages() as { role: string; content?: unknown }[];
    return (await this.options.storage.loadMessages(sessionId)) as {
      role: string;
      content?: unknown;
    }[];
  }

  async compact(sessionId: string): Promise<boolean> {
    const entry = this.entries.get(sessionId);
    if (!entry?.agent.compressHistory) return false;
    await entry.agent.compressHistory();
    return true;
  }

  // ============ 工作区 ============

  getWorkspace(): { path: string; name: string } | null {
    return this.workspace;
  }

  async setWorkspace(path: string): Promise<{ path: string; name: string }> {
    const name = basename(resolve(path)) || 'workspace';
    this.workspace = { path: resolve(path), name };
    this.workspaceExplicit = true;
    if (this.currentSessionId) {
      await this.options.storage.setSessionWorkspace(this.currentSessionId, this.workspace.path);
    }
    return this.workspace;
  }

  async clearWorkspace(): Promise<void> {
    if (this.currentSessionId) {
      await this.options.storage.setSessionWorkspace(this.currentSessionId, null);
    }
    this.applyDefaultWorkspace();
  }

  // ============ 生命周期 ============

  destroy(): void {
    for (const entry of this.entries.values()) entry.agent.destroy();
    this.entries.clear();
    this.globalListeners.clear();
    this.running.clear();
    this.queues.clear();
  }

  // ============ 内部 ============

  private defaultWorkspace(): string | null {
    const configure = this.options.defaultWorkspace;
    if (!configure) return null;
    try {
      return resolve(configure());
    } catch {
      return null;
    }
  }

  private applyDefaultWorkspace(): void {
    const path = this.defaultWorkspace();
    if (!path) {
      this.workspace = null;
      this.workspaceExplicit = false;
      return;
    }
    this.workspace = { path, name: basename(path) || 'workspace' };
    this.workspaceExplicit = false;
  }

  /** 恢复会话绑定的工作区；旧数据里指向默认目录的绑定归一化为 null */
  private async restoreWorkspace(sessionId: string): Promise<void> {
    const def = this.defaultWorkspace();
    if (!def) return;
    const bound = await this.options.storage.getSessionWorkspace(sessionId);
    if (bound && bound !== def && existsSync(bound)) {
      this.workspace = { path: bound, name: basename(bound) || 'workspace' };
      this.workspaceExplicit = true;
      return;
    }
    this.applyDefaultWorkspace();
    if (bound) await this.options.storage.setSessionWorkspace(sessionId, null);
  }

  private ensureEntry(sessionId: string): Entry {
    const existing = this.entries.get(sessionId);
    if (existing) return existing;

    const agent = this.options.createAgent(sessionId);
    const entry: Entry = { agent, frames: [], subscribers: new Set() };
    agent.on('event', (event: AgentEvent) => this.dispatch(sessionId, event));
    this.entries.set(sessionId, entry);
    return entry;
  }

  /** 向指定会话派发一个事件：写入帧历史并通知订阅者与全局监听（适配器用于注入合成事件）。 */
  dispatch(sessionId: string, event: AgentEvent): void {
    const entry = this.entries.get(sessionId);
    // 会话尚未初始化时不写帧历史、也没有会话订阅者，但仍要把事件送给全局监听，
    // 否则适配器注入的合成事件（如任务恢复失败）会被静默丢弃。
    if (entry) {
      const frame: StreamFrame = { seq: entry.frames.length, event };
      entry.frames.push(frame);
      for (const fn of entry.subscribers) {
        try {
          fn(frame);
        } catch (error) {
          console.error('[RuntimeHost] subscriber error:', error);
        }
      }
    }
    for (const fn of this.globalListeners) {
      try {
        fn({ sessionId, event });
      } catch (error) {
        console.error('[RuntimeHost] listener error:', error);
      }
    }
  }

  private async execute(
    sessionId: string,
    task: string,
    taskId?: string,
    traceId?: string,
  ): Promise<string> {
    const entry = this.ensureEntry(sessionId);
    this.running.set(sessionId, true);
    try {
      const runner = this.options.runTask;
      return runner
        ? await runner(sessionId, task, taskId, entry.agent, traceId)
        : await entry.agent.submit(task, taskId);
    } finally {
      this.running.set(sessionId, false);
      const queue = this.queues.get(sessionId);
      const next = queue?.shift();
      if (next !== undefined) {
        void this.execute(sessionId, next.task, undefined, next.traceId)
          .catch((error) => this.recordError(sessionId, error));
      }
    }
  }

  private recordError(sessionId: string, error: unknown): void {
    this.dispatch(sessionId, {
      type: 'error',
      error: {
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      },
      timestamp: Date.now(),
    } as AgentEvent);
  }
}
