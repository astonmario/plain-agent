/**
 * AgentManager —— HTTP 适配器对 RuntimeHost + TaskOrchestrator 的薄封装
 *
 * 会话/事件/排队/历史等共享逻辑都在 domain 的 RuntimeHost 里；
 * 长任务的权威状态在共享 TaskStore 里，本类只做适配：
 * - `/run`、`/queue` 经 TaskOrchestrator 执行，任务落库、崩溃后可按租约恢复；
 * - 任务列表/详情/审批/取消/恢复直接读 TaskStore，不复制状态机；
 * - 任务通知帧（进程内 seq）供 SSE 推送，重启后客户端重新拉一次列表即可。
 *
 * 运行语义（实现位于 RuntimeHost）：
 * - agent 不随任务结束销毁，常驻管理；
 * - 每个会话一份累积事件历史，seq 即数组下标，断线重连按 since 重放；
 * - 事件先入历史再广播给订阅者，重放与订阅之间无 await 不漏帧；
 * - 运行中再收到任务进队列，前一个任务结束自动执行下一个。
 */

import type {
  AgentEvent,
  PlainAgent,
  SessionStorage,
  TaskApprovalRecord,
  TaskEventRecord,
  TaskProcessRecord,
  TaskRecord,
  TaskStore,
  TaskVerificationRecord,
  LLMCallRecord,
  ReplayResult,
  ReplayToolMode,
} from '@plain-agent/domain';
import { RuntimeHost, TaskOrchestrator, submitInteractionAnswer, metrics } from '@plain-agent/domain';
import { TaskStoreQueue, WorkerPool, WorkerRegistry } from '@plain-agent/domain';
import type { AgentRuntime, RuntimeEvent, SpanRecord } from '@plain-agent/domain';
import { errorFields, log } from './logger';

/** SSE 帧：seq 为会话累积事件历史下标，客户端用 since=seq 断线续传 */
export interface StreamFrame {
  seq: number;
  event: AgentEvent;
}

/** 运行终态：流收到这些事件后关闭 */
export const TERMINAL_EVENTS = new Set(['done', 'task-end', 'error', 'stopped']);

/** 任务通知帧：seq 为进程内单调序号；重启后历史清空，客户端重新拉列表 */
export interface TaskFrame {
  seq: number;
  taskId?: string;
  /** 编排器事件名：task-created / task-event / task-completed ... */
  kind: string;
  /** 仅 agent-event 携带，便于前端增量渲染 */
  event?: AgentEvent;
  data?: unknown;
  at: number;
}

/** 任务详情聚合（与桌面端 TaskDetail 同构） */
export interface ServerTaskDetail {
  task: TaskRecord;
  events: TaskEventRecord[];
  processes: TaskProcessRecord[];
  verifications: TaskVerificationRecord[];
  approvals: TaskApprovalRecord[];
}

export interface TaskActionResult {
  ok: boolean;
  message?: string;
  taskId?: string;
}

/** 转发为任务通知帧的编排器事件 */
const TASK_NOTIFY_EVENTS = [
  'task-created',
  'task-event',
  'agent-event',
  'task-waiting-user',
  'task-waiting',
  'task-completed',
  'task-failed',
  'lease-renewed',
] as const;

/** 进程内保留的通知帧上限；超出后丢弃最旧的（seq 继续递增，不影响 since 过滤） */
const TASK_FRAME_LIMIT = 500;

export interface ManagerDeps {
  storage: SessionStorage;
  createAgent: (sessionId: string) => AgentRuntime;
  taskStore: TaskStore;
  /** 验证命令的工作目录；Server 未启用验证策略，仅作为编排器配置 */
  workspaceRoot?: string | (() => string);
  /** P2-C：调度池；不传或 slots<=0 时保持现有的单进程直跑行为。 */
  workerPool?: { slots?: number; pollIntervalMs?: number };
}

export class AgentManager {
  private readonly host: RuntimeHost;
  private readonly taskStore: TaskStore;
  private readonly orchestrator: TaskOrchestrator;
  /** 本进程的 worker 身份：编排器的 fencing 校验与调度池的租约必须一致。 */
  private readonly workerId = `server-${process.pid}`;
  private readonly workerRegistry: WorkerRegistry;
  private readonly workerPool: WorkerPool | null;

  private readonly taskFrames: TaskFrame[] = [];
  private readonly taskSubscribers = new Set<(frame: TaskFrame) => void>();
  private taskSeq = 0;

  constructor(private readonly deps: ManagerDeps) {
    this.taskStore = deps.taskStore;

    this.orchestrator = new TaskOrchestrator({
      taskStore: deps.taskStore,
      sessionStorage: deps.storage,
      workerId: this.workerId,
      workspaceRoot: deps.workspaceRoot,
      // 编排器需要 PlainAgent 的 runTurn/resume；会话由 RuntimeHost 统一持有
      createAgent: (sessionId) => this.host.getOrCreateAgent(sessionId) as unknown as PlainAgent,
      prepareAgent: (agent) => agent.loadHistory().then(() => undefined),
    });

    this.workerRegistry = new WorkerRegistry({ store: deps.taskStore });
    const slots = deps.workerPool?.slots ?? 0;
    this.workerPool = slots > 0
      ? new WorkerPool({
        workerId: this.workerId,
        queue: new TaskStoreQueue(deps.taskStore),
        slots,
        pollIntervalMs: deps.workerPool?.pollIntervalMs,
        registry: this.workerRegistry,
        execute: async lease => {
          // 执行仍由编排器负责：这里只交付已领取的租约，避免重复 claim 消耗 attempt。
          await this.orchestrator.runLeased(lease.taskId, lease.attempt, lease.leaseId);
        },
        onError: (error) => {
          log('error', 'worker pool tick failed', errorFields(error));
        },
      })
      : null;

    this.host = new RuntimeHost({
      storage: deps.storage,
      createAgent: deps.createAgent,
      runTask: (sessionId, task, taskId, agent, traceId) =>
        this.orchestrator.run(
          sessionId,
          task,
          taskId,
          agent as unknown as PlainAgent,
          { traceId },
        ),
      cancelTask: async (sessionId, taskId) => {
        if (taskId) {
          await this.orchestrator.cancel(taskId);
        } else {
          await this.orchestrator.cancelSession(sessionId);
        }
      },
    });

    for (const kind of TASK_NOTIFY_EVENTS) {
      this.orchestrator.on(kind, (payload: unknown) => this.pushTaskFrame(kind, payload));
    }

    // 指标：任务终态耗时与失败数。放在适配器而不是 core，
    // 因为「任务」是调度层概念，CLI/嵌入场景不必然走编排器。
    this.orchestrator.on('task-completed', (payload: unknown) => {
      this.recordTaskOutcome(payload, 'completed');
    });
    this.orchestrator.on('task-failed', (payload: unknown) => {
      this.recordTaskOutcome(payload, 'failed');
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

  run(
    sessionId: string,
    task: string,
    traceId?: string,
  ): { status: 'started' | 'queued'; startSeq: number; traceId: string } {
    return this.host.run(sessionId, task, traceId);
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

  // ============ 长任务（P3-E）============

  /** 进程启动时接管可恢复任务（租约过期的 running / 排队 / verifying）。 */
  async recoverTasks(): Promise<void> {
    await this.orchestrator.recover();
  }

  /**
   * P2-C：启动调度池。未配置 slots 时是空操作。
   * 必须在 recoverTasks 之后调用：先接管遗留任务，再开始轮询领取。
   */
  async startWorkerPool(): Promise<void> {
    if (!this.workerPool) return;
    await this.workerRegistry.register({
      workerId: this.workerId,
      capabilities: { os: process.platform, sandbox: 'local-process' },
      slots: this.workerPool.slots,
    });
    this.workerPool.start();
  }

  shutdown(): void {
    void this.workerPool?.stop();
    this.orchestrator.shutdown();
  }

  // ============ 可观测（P3）============

  /** 调度池槽位上限；未启用池时为 0 */
  get workerSlots(): number {
    return this.workerPool?.slots ?? 0;
  }

  /** 当前占用的槽位 */
  get workerActive(): number {
    return this.workerPool?.activeCount() ?? 0;
  }

  /**
   * 全局事件流（只读旁路）。
   * 适配器用它做结构化日志/审计，不参与渲染，因此返回取消订阅函数。
   */
  observeEvents(listener: (event: RuntimeEvent) => void): () => void {
    return this.host.onEvent(listener);
  }

  /** 指标用的任务计数：只查非终态，避免全表扫描 */
  async taskCounts(): Promise<{ queued: number; running: number; waiting: number }> {
    const [queued, running, waiting] = await Promise.all([
      this.taskStore.listTasks({ status: 'queued' }),
      this.taskStore.listTasks({ status: 'running' }),
      this.taskStore.listTasks({
        status: ['waiting_child', 'waiting_process', 'waiting_user', 'blocked', 'verifying', 'paused'],
      }),
    ]);
    return { queued: queued.length, running: running.length, waiting: waiting.length };
  }

  /** 任务进入终态：记录耗时与失败数；起点从库里取，进程重启后接管的旧任务同样有值 */
  private recordTaskOutcome(payload: unknown, outcome: 'completed' | 'failed'): void {
    if (outcome === 'failed') {
      metrics.inc('task_failures_total', '任务失败次数');
    }
    const taskId = (payload as { taskId?: unknown } | null)?.taskId;
    if (typeof taskId !== 'string') return;
    void this.taskStore
      .getTask(taskId)
      .then((task) => {
        if (!task) return;
        metrics.observe('task_duration_ms', '任务耗时（创建到终态）', Date.now() - task.createdAt, { outcome });
      })
      .catch(() => {
        // 指标缺失不影响任务状态机
      });
  }

  /** 最近的任务，按更新时间倒序。 */
  async listTasks(limit = 50): Promise<TaskRecord[]> {
    const tasks = await this.taskStore.listTasks();
    return tasks
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(limit, 200)));
  }

  /** 任务详情：任务 + 事件 + 进程 + 验证 + 审批。 */
  async getTaskDetail(taskId: string): Promise<ServerTaskDetail | null> {
    const task = await this.taskStore.getTask(taskId);
    if (!task) return null;
    const [events, processes, verifications, approvals] = await Promise.all([
      this.taskStore.listEvents(taskId),
      this.taskStore.listProcesses(taskId),
      this.taskStore.listVerifications(taskId),
      this.taskStore.listApprovals(taskId),
    ]);
    return { task, events, processes, verifications, approvals };
  }

  listPendingApprovals(): Promise<TaskApprovalRecord[]> {
    return this.taskStore.listPendingApprovals();
  }

  /** 任务的 span 时间线（P3 trace 查询）；按开始时间升序 */
  listSpans(taskId: string): Promise<SpanRecord[]> {
    return this.taskStore.listSpans({ taskId });
  }

  /** 任务的 LLM 调用记录（P3 回放素材）；按发生顺序 */
  listLLMCalls(taskId: string): Promise<LLMCallRecord[]> {
    return this.taskStore.listLLMCalls({ taskId });
  }

  /** 回放任务并返回轨迹；只读记录，不改任务状态、不写库 */
  async replayTask(taskId: string, mode: ReplayToolMode): Promise<ReplayResult | null> {
    const task = await this.taskStore.getTask(taskId);
    if (!task) return null;
    const agent = this.host.getOrCreateAgent(task.sessionId);
    if (!agent.replay) throw new Error('当前 Runtime 不支持回放');
    return agent.replay(taskId, { mode });
  }

  /**
   * 审批决策：落库 -> 登记唤醒 -> 异步唤醒任务。
   * 唤醒会继续跑模型，所以不阻塞 HTTP 返回。
   */
  async decideApproval(
    approvalId: string,
    status: 'allowed' | 'denied',
    answer?: string[],
  ): Promise<TaskActionResult> {
    const approval = await this.taskStore.getApproval(approvalId);
    if (!approval) return { ok: false, message: '审批不存在' };

    const decided = await this.taskStore.decideApproval(approvalId, {
      status,
      decidedBy: 'server',
      answer,
    });
    if (!decided) {
      return { ok: false, message: '审批已决策或已过期', taskId: approval.taskId };
    }

    try {
      await this.taskStore.createWakeup({
        taskId: approval.taskId,
        reason: status === 'allowed' ? 'approval_granted' : 'approval_rejected',
        sourceId: approvalId,
        attempt: approval.attempt,
      });
    } catch {
      // 唤醒登记失败不影响决策本身
    }

    const target = await this.taskStore.getTask(approval.taskId);
    void this.orchestrator.resume(approval.taskId).catch((error) => {
      if (target) this.emitTaskError(target.sessionId, error);
    });
    return { ok: true, taskId: approval.taskId };
  }

  async cancelTask(taskId: string): Promise<boolean> {
    return this.orchestrator.cancel(taskId);
  }

  /** 手动恢复：异步推进，不阻塞 HTTP 返回。 */
  async resumeTask(taskId: string): Promise<TaskActionResult> {
    const task = await this.taskStore.getTask(taskId);
    if (!task) return { ok: false, message: '任务不存在' };
    if (task.status === 'completed' || task.status === 'cancelled') {
      return { ok: false, message: `任务已是终态（${task.status}）`, taskId };
    }
    void this.orchestrator.resume(taskId).catch((error) => {
      this.emitTaskError(task.sessionId, error);
    });
    return { ok: true, taskId };
  }

  /** 任务通知帧：seq >= since 的历史帧（SSE 重挂用）。 */
  taskFramesSince(since: number): TaskFrame[] {
    return this.taskFrames.filter((frame) => frame.seq >= since);
  }

  subscribeTasks(fn: (frame: TaskFrame) => void): () => void {
    this.taskSubscribers.add(fn);
    return () => this.taskSubscribers.delete(fn);
  }

  /** 向会话广播一个事件（任务恢复失败等错误提示走这里）。 */
  private emitTaskError(sessionId: string, error: unknown): void {
    this.host.dispatch(sessionId, {
      type: 'error',
      error: {
        name: 'TaskError',
        message: error instanceof Error ? error.message : String(error),
      },
      timestamp: Date.now(),
    });
  }

  private pushTaskFrame(kind: string, payload: unknown): void {
    const record = payload as { taskId?: unknown; event?: AgentEvent } | null;
    const frame: TaskFrame = {
      seq: this.taskSeq++,
      taskId: typeof record?.taskId === 'string' ? record.taskId : undefined,
      kind,
      event: record?.event,
      data: payload,
      at: Date.now(),
    };

    this.taskFrames.push(frame);
    if (this.taskFrames.length > TASK_FRAME_LIMIT) {
      this.taskFrames.splice(0, this.taskFrames.length - TASK_FRAME_LIMIT);
    }
    for (const fn of this.taskSubscribers) {
      try {
        fn(frame);
      } catch (error) {
        console.error('[AgentManager] task subscriber error:', error);
      }
    }
  }
}
