/**
 * HTTP 路由 —— Hono + SSE
 *
 * 事件流（对齐 any-code 的成熟做法）：
 * - POST /api/sessions/:id/run    提交任务，响应即 SSE 流（回放本 run 起点之后的事件 + 订阅 live）
 * - GET  /api/sessions/:id/stream?since=N  重挂续传：重放 seq>N 的历史帧 + 续订 live
 * - 帧格式 {seq, event}，seq 为会话累积事件历史下标
 * - 重放时过滤已回答的 interaction 事件，避免重挂重复弹窗
 * - 15s keepalive 注释帧；终态帧后关闭流；客户端 abort 清理
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { stream } from 'hono/streaming';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionStorage } from '@plain-agent/domain';
import { hasPendingInteraction, metrics, parseTraceparent } from '@plain-agent/domain';
import { AgentManager, TERMINAL_EVENTS } from './manager';
import type { StreamFrame, TaskFrame } from './manager';
import { createTokenGuard } from './auth';
import { SettingsStore } from './settings';
import { errorFields, log } from './logger';

export interface AppInfo {
  model: string;
  baseUrl?: string;
  toolCount: number;
  persisted: boolean;
  project?: string;
}

export interface AppDeps {
  manager: AgentManager;
  storage: SessionStorage;
  info: AppInfo;
  /** 远程访问 token；空字符串 = 不鉴权（仅绑定 loopback 时使用） */
  token?: string;
  /** 手机端静态页目录；不传则不提供 `/` */
  publicDir?: string;
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

/** 重放时丢弃已不再 pending 的 interaction 事件 */
function replayable(frame: StreamFrame): boolean {
  if (frame.event.type === 'interaction') {
    return hasPendingInteraction(frame.event.id);
  }
  return true;
}

export function buildApp(deps: AppDeps): Hono {
  const { manager, storage, info } = deps;
  const app = new Hono();
  const settingsStore = new SettingsStore();

  // 远程提交的幂等去重：手机弱网/切后台会重发同一条指令
  const recentCids = new Map<string, number>();
  const CID_TTL_MS = 10 * 60 * 1000;

  const pruneCids = (now: number): void => {
    for (const [cid, at] of recentCids) {
      if (now - at > CID_TTL_MS) recentCids.delete(cid);
    }
  };

  const readCid = (body: unknown): string | null => {
    if (!body || typeof body !== 'object') return null;
    const raw = (body as { cid?: unknown }).cid;
    return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 128) : null;
  };

  /**
   * 上游 trace 注入：只认 W3C traceparent。
   * 无效或缺失时返回 undefined，由 Runtime 为这次提交生成新 trace。
   */
  const inboundTraceId = (c: Context): string | undefined =>
    parseTraceparent(c.req.header('traceparent'))?.traceId;

  app.use('/*', cors());

  // 远程鉴权：token 为空时不挂（只有绑 loopback 才有这种用法）
  if (deps.token) {
    app.use('/*', createTokenGuard(deps.token));
  }

  // ---- 手机端页面 ----

  app.get('/', async (c) => {
    if (!deps.publicDir) return c.text('remote ui not configured', 503);
    try {
      const html = await readFile(join(deps.publicDir, 'index.html'), 'utf-8');
      return c.html(html);
    } catch {
      return c.text('手机端页面尚未就绪：server/public/index.html 不存在', 503);
    }
  });

  app.get('/health', (c) =>
    c.json({ status: 'ok', timestamp: Date.now(), version: '0.2.0' }),
  );

  app.get('/api/config', (c) =>
    c.json({ model: info.model, baseUrl: info.baseUrl, tools: info.toolCount, project: info.project }),
  );

  /**
   * Prometheus 抓取端点。
   * 计数在 core（LLM/工具）里累加，队列/池这类瞬时值在抓取时计算：
   * 它们本质上是从存储里读出来的状态，单独维护一份内存副本只会不一致。
   */
  app.get('/metrics', async (c) => {
    const counts = await manager.taskCounts();
    metrics.set('queue_depth', '排队等待执行的任务数', counts.queued);
    metrics.set('tasks_running', '正在执行的任务数', counts.running);
    metrics.set('tasks_waiting', '等待外部事件（审批/进程/子任务）的任务数', counts.waiting);
    metrics.set('sessions_running', '正在运行任务的会话数', manager.runningSessions().length);
    metrics.set('worker_slots', '本进程调度池槽位上限', manager.workerSlots);
    metrics.set('worker_active', '本进程调度池已占用槽位', manager.workerActive);
    return c.text(metrics.render(), 200, {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    });
  });

  // ---- 会话管理 ----

  app.post('/api/sessions', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const sessionId = randomUUID();
    await storage.createSession(sessionId, typeof body?.title === 'string' ? body.title : '');
    return c.json({ sessionId }, 201);
  });

  app.get('/api/sessions', async (c) => {
    const sessions = await storage.listSessions();
    return c.json({ sessions });
  });

  app.patch('/api/sessions/:sessionId', async (c) => {
    const sessionId = c.req.param('sessionId');
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.title !== 'string') return c.json({ error: 'Missing title' }, 400);
    await storage.renameSession(sessionId, body.title);
    return c.json({ ok: true });
  });

  app.delete('/api/sessions/:sessionId', async (c) => {
    const sessionId = c.req.param('sessionId');
    manager.destroy(sessionId);
    await storage.deleteSession(sessionId);
    return c.json({ ok: true });
  });

  app.get('/api/sessions/:sessionId/messages', async (c) => {
    const messages = await manager.messages(c.req.param('sessionId'));
    return c.json({ messages });
  });

  /**
   * 确保进程内有该会话的 agent 实例，返回当前事件水位。
   * 远程客户端在"还没发第一条消息"时就要挂事件流，而 /stream 对未实例化的会话返回 404。
   */
  app.post('/api/sessions/:sessionId/attach', async (c) => {
    const sessionId = c.req.param('sessionId');
    const seq = await manager.ensure(sessionId);
    return c.json({ seq, running: manager.isRunning(sessionId) });
  });

  app.get('/api/sessions/:sessionId/events', async (c) => {
    const sessionId = c.req.param('sessionId');
    // agent 活着用内存全量（含未落库的最新事件），否则读存储
    const events = manager.has(sessionId)
      ? manager.frames(sessionId).map((f) => f.event)
      : await storage.loadEvents(sessionId);
    return c.json({ events });
  });

  // ---- 任务执行 ----

  // POST /api/sessions/:id/run —— 提交任务，SSE 流式响应
  app.post('/api/sessions/:sessionId/run', async (c) => {
    const sessionId = c.req.param('sessionId');
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.task !== 'string' || !body.task.trim()) {
      return c.json({ error: 'Missing or invalid task' }, 400);
    }

    const { startSeq, traceId } = manager.run(sessionId, body.task.trim(), inboundTraceId(c));

    return stream(c, async (s) => {
      for (const [k, v] of Object.entries(SSE_HEADERS)) c.header(k, v);
      c.header('X-Trace-Id', traceId);
      let closed = false;
      // 回调必须等到流真正结束：Hono 在回调 resolve 后就关流，
      // 而任务执行是异步的，提前返回会把后续帧全部丢掉。
      let resolveClosed: () => void = () => {};
      const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });
      const finish = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        unsub?.();
        resolveClosed();
      };
      const send = (frame: StreamFrame) => {
        if (closed) return;
        void s.write(`data: ${JSON.stringify(frame)}\n\n`).then(() => {
          if (TERMINAL_EVENTS.has(frame.event.type)) finish();
        });
      };
      const keepalive = setInterval(() => {
        if (!closed) void s.write(': keepalive\n\n');
      }, 15000);
      c.req.raw.signal.addEventListener('abort', finish, { once: true });

      // 先订阅再重放（中间无 await），startSeq 之后到的帧都在历史里，不漏不重
      const unsub = manager.subscribe(sessionId, send);
      if (unsub === null) {
        finish();
        return;
      }
      for (const frame of manager.frames(sessionId)) {
        if (frame.seq >= startSeq && replayable(frame)) send(frame);
      }
      await closedPromise;
    });
  });

  // GET /api/sessions/:id/stream?since=N —— 重挂续传
  app.get('/api/sessions/:sessionId/stream', (c) => {
    const sessionId = c.req.param('sessionId');
    if (!manager.has(sessionId)) {
      return c.json({ error: 'session not running' }, 404);
    }
    const sinceRaw = c.req.query('since');
    const since = sinceRaw === undefined || sinceRaw === '' ? -1 : Number(sinceRaw);

    return stream(c, async (s) => {
      for (const [k, v] of Object.entries(SSE_HEADERS)) c.header(k, v);
      let closed = false;
      let resolveClosed: () => void = () => {};
      const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });
      const finish = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        unsub?.();
        resolveClosed();
      };
      const send = (frame: StreamFrame) => {
        if (closed) return;
        void s.write(`data: ${JSON.stringify(frame)}\n\n`).then(() => {
          if (TERMINAL_EVENTS.has(frame.event.type)) finish();
        });
      };
      const keepalive = setInterval(() => {
        if (!closed) void s.write(': keepalive\n\n');
      }, 15000);
      c.req.raw.signal.addEventListener('abort', finish, { once: true });

      // 同步重放 + 订阅之间无 await，不会漏帧
      const unsub = manager.subscribe(sessionId, send);
      const start = Number.isFinite(since) ? Math.max(0, Math.floor(since) + 1) : 0;
      for (const frame of manager.frames(sessionId)) {
        if (frame.seq >= start && replayable(frame)) send(frame);
      }
      await closedPromise;
    });
  });

  app.post('/api/sessions/:sessionId/stop', (c) => {
    const ok = manager.stop(c.req.param('sessionId'));
    return ok ? c.json({ ok: true }) : c.json({ error: 'Session not found' }, 404);
  });

  app.post('/api/sessions/:sessionId/queue', async (c) => {
    const sessionId = c.req.param('sessionId');
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.task !== 'string' || !body.task.trim()) {
      return c.json({ error: 'Missing or invalid task' }, 400);
    }

    const cid = readCid(body);
    const now = Date.now();
    pruneCids(now);
    if (cid && recentCids.has(cid)) {
      return c.json({ status: 'duplicate', startSeq: 0 });
    }

    // 与本地 CLI 共用同一个库：别人写过盘就拒绝，而不是覆盖
    if (await manager.guardExternalWrite(sessionId) === 'stale') {
      return c.json(
        { error: 'stale_session', message: '会话已被其他进程修改，请重新打开该会话' },
        409,
      );
    }

    const { status, startSeq, traceId } = manager.run(
      sessionId,
      body.task.trim(),
      inboundTraceId(c),
    );
    if (cid) recentCids.set(cid, Date.now());
    return c.json({ status, startSeq, traceId });
  });

  app.get('/api/sessions/:sessionId/queue', (c) => {
    return c.json({ queued: manager.queuedTasks(c.req.param('sessionId')) });
  });

  app.post('/api/sessions/:sessionId/compact', async (c) => {
    const ok = await manager.compact(c.req.param('sessionId'));
    return ok ? c.json({ ok: true }) : c.json({ error: 'Session not found' }, 404);
  });

  app.post('/api/sessions/:sessionId/interact', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.interactionId !== 'string') {
      return c.json({ error: 'Missing interactionId' }, 400);
    }
    manager.interact(body.interactionId, Array.isArray(body.answers) ? body.answers : []);
    return c.json({ ok: true });
  });

  app.get('/api/running', (c) => c.json({ running: manager.runningSessions() }));

  // ---- 长任务（P3-E）：与 Desktop 共用同一套 TaskStore 语义 ----

  app.get('/api/tasks', async (c) => {
    const raw = c.req.query('limit');
    const limit = raw === undefined || raw === '' ? 50 : Number(raw);
    const tasks = await manager.listTasks(Number.isFinite(limit) ? limit : 50);
    return c.json({ tasks });
  });

  // 注意：具体路径必须排在 /api/tasks/:taskId 之前，否则会被当作 taskId
  app.get('/api/tasks/approvals', async (c) => c.json({ approvals: await manager.listPendingApprovals() }));

  // 任务通知流：进程内 seq，重启后客户端重新拉列表即可
  app.get('/api/tasks/stream', (c) => {
    const sinceRaw = c.req.query('since');
    const since = sinceRaw === undefined || sinceRaw === '' ? -1 : Number(sinceRaw);
    const start = Number.isFinite(since) ? Math.max(0, Math.floor(since) + 1) : 0;

    return stream(c, async (s) => {
      for (const [k, v] of Object.entries(SSE_HEADERS)) c.header(k, v);
      let closed = false;
      let resolveClosed: () => void = () => {};
      const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });
      const finish = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        unsub();
        resolveClosed();
      };
      const send = (frame: TaskFrame) => {
        if (closed) return;
        void s.write(`data: ${JSON.stringify(frame)}\n\n`);
      };
      const keepalive = setInterval(() => {
        if (!closed) void s.write(': keepalive\n\n');
      }, 15000);
      c.req.raw.signal.addEventListener('abort', finish, { once: true });

      // 先订阅再重放，中间无 await，不漏不重
      const unsub = manager.subscribeTasks(send);
      for (const frame of manager.taskFramesSince(start)) send(frame);
      await closedPromise;
    });
  });

  app.get('/api/tasks/:taskId', async (c) => {
    const detail = await manager.getTaskDetail(c.req.param('taskId'));
    return detail ? c.json(detail) : c.json({ error: 'Task not found' }, 404);
  });

  // 任务的 span 时间线（P3 trace）：定位失败到具体 LLM 调用 / 工具 / 轮次
  app.get('/api/tasks/:taskId/spans', async (c) => {
    const spans = await manager.listSpans(c.req.param('taskId'));
    return c.json({ spans });
  });

  // 任务的 LLM 调用记录（P3 回放素材）
  app.get('/api/tasks/:taskId/llm-calls', async (c) => {
    const calls = await manager.listLLMCalls(c.req.param('taskId'));
    return c.json({ calls });
  });

  // 回放：只读记录重跑一次，返回逐步轨迹与差异；不修改任务状态
  app.post('/api/tasks/:taskId/replay', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const mode = body?.mode ?? 're-execute';
    if (mode !== 're-execute' && mode !== 'mock') {
      return c.json({ error: 'mode 必须是 re-execute 或 mock' }, 400);
    }
    try {
      const result = await manager.replayTask(c.req.param('taskId'), mode);
      return result ? c.json(result) : c.json({ error: 'Task not found' }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log('warn', 'task replay failed', { taskId: c.req.param('taskId'), mode, error: message });
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/tasks/:taskId/cancel', async (c) => {
    const ok = await manager.cancelTask(c.req.param('taskId'));
    return c.json({ ok });
  });

  app.post('/api/tasks/:taskId/resume', async (c) => {
    return c.json(await manager.resumeTask(c.req.param('taskId')));
  });

  app.post('/api/approvals/:approvalId/decision', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const status = body?.status;
    if (status !== 'allowed' && status !== 'denied') {
      return c.json({ error: 'status 必须是 allowed 或 denied' }, 400);
    }
    const answer = Array.isArray(body?.answer) ? body.answer.map(String) : undefined;
    return c.json(await manager.decideApproval(c.req.param('approvalId'), status, answer));
  });

  // ---- 设置管理 ----

  app.get('/api/settings', (c) => {
    const settings = settingsStore.load();
    return c.json(settings);
  });

  app.patch('/api/settings', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const currentSettings = settingsStore.load();

    // 合并更新
    const updatedSettings = {
      ...currentSettings,
      ...body,
    };

    // 验证必填字段
    if (typeof updatedSettings.apiKey !== 'string' ||
        typeof updatedSettings.model !== 'string' ||
        typeof updatedSettings.baseUrl !== 'string') {
      return c.json({ error: '缺少必填字段' }, 400);
    }

    settingsStore.save(updatedSettings);
    return c.json({ message: '设置已保存' });
  });

  app.notFound((c) => c.json({ error: 'Not Found' }, 404));
  app.onError((err, c) => {
    log('error', 'http handler failed', { path: c.req.path, method: c.req.method, ...errorFields(err) });
    return c.json({ error: 'Internal Server Error', message: err.message }, 500);
  });

  return app;
}
