/**
 * HTTP Server 入口
 *
 * 装配：.env（从 cwd 向上逐级找）→ 按项目隔离的 SQLite 存储 → 常驻 AgentManager → Hono 路由
 * 用法：pnpm --filter @plain-agent/server dev [--port=3000]
 */

import { serve } from '@hono/node-server';
import {
  PlainAgent,
  SQLiteStorage,
  MemoryStorage,
  getBuiltinTools,
} from '@plain-agent/domain';
import type {
  SessionStorage,
  PermissionMode,
  AgentRuntime,
  TaskStore,
} from '@plain-agent/domain';
import { readFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, join, dirname, isAbsolute } from 'path';
import { homedir, networkInterfaces } from 'os';
import { fileURLToPath } from 'url';
import { AgentManager } from './manager';
import { buildApp } from './app';
import { errorFields, log } from './logger';

/** 命中的 .env 所在目录，用于解析 WORKSPACE 这类相对路径 */
let envDir: string | null = null;

/** 从 cwd 向上逐级找 .env（就近优先），再 ~/.plain-agent/.env 兜底 */
function loadEnv(): void {
  const candidates: string[] = [];
  let dir = process.cwd();
  while (true) {
    candidates.push(join(dir, '.env'));
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(join(homedir(), '.plain-agent', '.env'));
  for (const envPath of candidates) {
    if (!existsSync(envPath)) continue;
    // 记住命中的 .env 目录：WORKSPACE 的相对路径以它为基准
    if (!envDir) envDir = dirname(envPath);
    try {
      const content = readFileSync(envPath, 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIndex = trimmed.indexOf('=');
        if (eqIndex === -1) continue;
        const key = trimmed.slice(0, eqIndex).trim();
        const value = trimmed.slice(eqIndex + 1).trim();
        if (key && !process.env[key]) process.env[key] = value;
      }
    } catch {
      /* 读取失败跳过 */
    }
  }
}

loadEnv();

if (!process.env.API_KEY) {
  console.error('❌ 错误: 未配置 API_KEY\n');
  console.log('请创建 .env 文件（项目目录或 ~/.plain-agent/.env）:');
  console.log('  API_KEY=your-api-key');
  console.log('  MODEL=deepseek-chat');
  console.log('  BASE_URL=https://api.deepseek.com\n');
  process.exit(1);
}

// 会话按项目隔离：每个 cwd 一个独立 DB（与 TUI 同一约定）
let storage: SQLiteStorage | MemoryStorage;
let taskStore: TaskStore;
let persisted = false;
const projectKey = process.cwd().replace(/[/\\:]/g, '-');
try {
  const dir = join(homedir(), '.plain-agent', 'projects');
  mkdirSync(dir, { recursive: true });
  storage = new SQLiteStorage(join(dir, `${projectKey}.db`));
  taskStore = storage.getTaskStore();
  persisted = true;
} catch {
  storage = new MemoryStorage();
  taskStore = storage.getTaskStore();
}

/** 工作区根：默认 cwd，可用 WORKSPACE 指到子包（相对路径以 .env 目录为基准） */
function resolveWorkspace(): string {
  const raw = process.env.WORKSPACE?.trim();
  if (!raw) return process.cwd();
  return isAbsolute(raw) ? raw : resolve(envDir ?? process.cwd(), raw);
}

const workspace = resolveWorkspace();

const info = {
  model: process.env.MODEL || 'deepseek-chat',
  baseUrl: process.env.BASE_URL,
  toolCount: getBuiltinTools().length + 4, // +4 for subagent tools
  persisted,
  project: workspace,
};

function createAgent(sessionId: string): AgentRuntime {
  const llmConfig = {
    provider: 'openai' as const,
    apiKey: process.env.API_KEY!,
    model: info.model,
    baseUrl: info.baseUrl,
  };

  return new PlainAgent({
    llm: llmConfig,
    tools: getBuiltinTools(),
    enableSubagents: true,
    subagentConfig: {
      maxConcurrency: 3,
      maxDepth: 2,
    },
    storage,
    taskStore,
    sessionId,
    workspaceRoot: workspace,
    permissionMode: (process.env.PERMISSION_MODE as PermissionMode) || 'trust',
    maxIterations: 150,
    historyManagement: {
      enabled: true,
      maxTokens: 200_000,
      compressionThreshold: 150_000,
      aggressiveThreshold: 180_000,
      maxToolOutputLength: 1000,
      keepRecentMessages: 10,
    },
  });
}

const manager = new AgentManager({
  storage,
  createAgent,
  taskStore,
  workspaceRoot: workspace,
  // P2-C：可选的调度池。默认关闭，保持单进程直跑语义；
  // 多 worker 部署时用 WORKER_POOL_SLOTS 打开，由池统一领取排队/过期任务。
  workerPool: { slots: Number(process.env.WORKER_POOL_SLOTS) || 0 },
});

// ---- 监听地址与远程鉴权 ----

const hostArg = process.argv.find((a) => a.startsWith('--host='));
const hostname = hostArg
  ? hostArg.split('=')[1]
  : process.env.HOST || '127.0.0.1';
const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
const remoteToken = (process.env.REMOTE_TOKEN || '').trim();

if (!isLoopback && !remoteToken) {
  console.error('❌ 绑定非 loopback 地址时必须配置 REMOTE_TOKEN，否则服务器拒绝启动。');
  console.error('   生成一个：node -e "console.log(require(\'crypto\').randomBytes(18).toString(\'base64url\'))"');
  console.error('   然后：REMOTE_TOKEN=<token> pnpm server --host=0.0.0.0');
  process.exit(1);
}

const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public');

const app = buildApp({
  manager,
  storage,
  info,
  // 只要配了 REMOTE_TOKEN 就启用鉴权（本地也能测）；没配且绑 loopback 则不鉴权
  token: remoteToken,
  publicDir,
});

const portArg = process.argv.find((a) => a.startsWith('--port='));
const port = portArg ? Number(portArg.split('=')[1]) : Number(process.env.PORT) || 3000;

// 接管上次进程遗留的可恢复任务（租约过期 / 排队 / verifying）
void manager.recoverTasks()
  .then(() => manager.startWorkerPool())
  .catch((error) => {
    log('error', 'failed to recover persisted tasks', errorFields(error));
  });

/**
 * 值得落结构化日志的事件：任务边界、错误与审计类事件。
 * tool_start / text_delta / iteration 太吵，用量改由指标承担。
 */
const LOGGED_EVENTS = new Set([
  'task-start',
  'task-end',
  'stopped',
  'verification',
  'sandbox-denied',
  'subagent-completed',
]);

manager.observeEvents(({ sessionId, event }) => {
  const base = {
    session_id: sessionId,
    trace_id: event.traceId,
    task_id: event.taskId,
    kind: event.type,
  };
  if (event.type === 'error') {
    log('error', 'agent error', { ...base, error: event.error.message, error_name: event.error.name });
    return;
  }
  if (!LOGGED_EVENTS.has(event.type)) return;
  log('info', `agent ${event.type}`, base);
});

/** 列出可用的局域网地址，手机填其中一个 */
function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) out.push(item.address);
    }
  }
  return out;
}

console.log(`\n🚀 Plain Agent HTTP Server`);
console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
if (isLoopback) {
  console.log(`📍 地址: http://127.0.0.1:${port}`);
} else {
  for (const address of lanAddresses()) {
    console.log(`📱 手机访问: http://${address}:${port}/`);
  }
  console.log(`🔑 鉴权: 已启用（token 长度 ${remoteToken.length}，不在日志中回显）`);
}
console.log(`📊 配置: ${info.model}${info.persisted ? '' : ' · 内存模式'}`);
console.log(`🔧 工具: ${info.toolCount} 个`);
console.log(`📁 工作区: ${info.project}`);
console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);
console.log(`📖 主要端点:`);
console.log(`  GET  /health                              - 健康检查`);
console.log(`  GET  /metrics                             - Prometheus 指标`);
console.log(`  GET  /                                    - 手机端页面`);
console.log(`  GET  /api/sessions                        - 会话列表`);
console.log(`  POST /api/sessions/:id/attach             - 实例化会话并取事件水位`);
console.log(`  POST /api/sessions/:id/queue              - 排队任务（支持 cid 幂等）`);
console.log(`  GET  /api/sessions/:id/stream?since=N     - 事件流（SSE，断线续传）`);
console.log(`  POST /api/sessions/:id/stop               - 停止并清空队列`);
console.log(`  POST /api/sessions/:id/interact           - 回答审批 / 提问`);
console.log(`  POST /api/sessions/:id/compact            - 手动压缩历史`);
console.log(`  GET  /api/running                         - 运行中会话`);
console.log(`  GET  /api/tasks?limit=N                   - 长任务列表`);
console.log(`  GET  /api/tasks/:taskId                   - 任务详情（事件/进程/验证/审批）`);
console.log(`  GET  /api/tasks/:taskId/spans             - 任务 span 时间线（trace）`);
console.log(`  GET  /api/tasks/approvals                 - 待决策审批`);
console.log(`  POST /api/approvals/:id/decision          - 审批决策（allowed/denied + answer）`);
console.log(`  POST /api/tasks/:taskId/cancel|resume     - 取消 / 恢复任务`);
console.log(`  GET  /api/tasks/stream?since=N            - 任务通知流（SSE）`);
if (isLoopback) {
  console.log(`\n提示：要让手机连上，用 REMOTE_TOKEN=<token> pnpm server --host=0.0.0.0`);
}
console.log(`\n按 Ctrl+C 停止服务器\n`);

serve({ fetch: app.fetch, port, hostname });

// 启动事实落一行结构化日志：容器里排障时先看它，再对比 /metrics
log('info', 'server listening', {
  port,
  host: hostname,
  model: info.model,
  workspace: info.project,
  persisted: info.persisted,
  worker_slots: Number(process.env.WORKER_POOL_SLOTS) || 0,
  auth: remoteToken ? 'token' : 'none',
});
