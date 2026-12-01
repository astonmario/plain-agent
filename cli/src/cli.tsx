/**
 * TUI 入口
 *
 * 职责：环境装配（.env / API Key / 存储）、启动参数（--resume/--continue/--sessions）、
 * 以及 Ink 实例生命周期。
 *
 * 会话实例、事件路由、任务与工作区统一由 RuntimeHost 持有（与 Server/Desktop 同一套
 * Runtime API），这里只把 CLI 专属环境注入 createAgent，TUI 只负责渲染。
 *
 * 会话切换/清屏必须 unmount 旧 Ink 实例 + 清屏转义码 + 重新 render：
 * Ink 的 fullStaticOutput 是 append-only，<Static> 已写入终端 scrollback 的旧消息
 * 在同一实例内无法清除（借鉴 any-code/tui 的教训）。
 */

import React from 'react';
import { render } from 'ink';
import {
  PlainAgent,
  RuntimeHost,
  SQLiteStorage,
  MemoryStorage,
  TaskOrchestrator,
  getBuiltinTools,
  loadMcpTools,
  loadProjectMcp,
} from '@plain-agent/domain';
import type {
  PermissionMode,
  Tool,
  TaskStore,
  TaskVerificationPolicy,
} from '@plain-agent/domain';
import { readFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, join, dirname, isAbsolute } from 'path';
import { homedir } from 'os';
import App from './components/App';
import { TUI_SYSTEM_PROMPT } from './prompt';

/**
 * 从 cwd 向上逐级找 .env（就近优先），找不到再用 ~/.plain-agent/.env 兜底。
 * pnpm --filter 启动时 cwd 是包目录，需要向上找才能命中项目根目录的 .env
 */
/** 命中的 .env 所在目录，用于解析 WORKSPACE 这类相对路径 */
let envDir: string | null = null;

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
    // 记住命中的 .env 所在目录：WORKSPACE 这类相对路径以它为基准，
    // 否则 `pnpm --filter cli dev`（cwd = cli/）会把 domain 解析成 cli/domain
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

/**
 * 交互式 TUI 和 `task resume` 需要模型；
 * 只读子命令（task list/status/sessions/skill）不应该被 API Key 挡在门外。
 */
function requireApiKey(): void {
  if (process.env.API_KEY) return;
  console.error('❌ 错误: 未配置 API_KEY\n');
  console.log('请创建 .env 文件（当前目录或 ~/.plain-agent/.env）:');
  console.log('  API_KEY=your-api-key');
  console.log('  MODEL=deepseek-chat');
  console.log('  BASE_URL=https://api.deepseek.com\n');
  process.exit(1);
}

// 优先 SQLite 持久化（Node 22+），Node 20 回退内存会话
// 会话按项目隔离：每个 cwd 一个独立 DB（借鉴 any-code 的 projectKey 语义），
// /resume、--sessions、--continue 都只看到自己项目的会话
let storage: SQLiteStorage | MemoryStorage;
let taskStore: TaskStore;
let persisted = false;
let dbPath: string | undefined;
const projectKey = process.cwd().replace(/[/\\:]/g, '-');
try {
  const dir = join(homedir(), '.plain-agent', 'projects');
  mkdirSync(dir, { recursive: true });
  dbPath = join(dir, `${projectKey}.db`);
  storage = new SQLiteStorage(dbPath);
  taskStore = storage.getTaskStore();
  persisted = true;
} catch {
  storage = new MemoryStorage();
  taskStore = storage.getTaskStore();
}

// 加载 MCP 工具（启动时加载，所有 agent 实例共享）
let mcpTools: Tool[] = [];
let mcpCleanup: (() => Promise<void>) | null = null;

async function loadMcp(): Promise<void> {
  try {
    const mcpConfig = loadProjectMcp(process.cwd());
    if (Object.keys(mcpConfig).length > 0) {
      console.log('🔌 加载 MCP 服务器...');
      const mcpManager = await loadMcpTools(mcpConfig);
      mcpTools = mcpManager.tools;
      mcpCleanup = mcpManager.cleanup;
      if (mcpTools.length > 0) {
        console.log(`✅ 已加载 ${mcpTools.length} 个 MCP 工具`);
      }
    }
  } catch (err) {
    console.warn('⚠️  MCP 加载失败:', (err as Error).message);
    mcpTools = [];
    mcpCleanup = null;
  }
}

/**
 * 工作区根：默认 cwd，可用 WORKSPACE 指到子包。
 * monorepo 里把工作区锁到某个包，验证探测才会命中该包自己的 typecheck，
 * 而不是根目录那条 `pnpm -r typecheck`（全仓跑一遍）。
 * 相对路径以 .env 所在目录为基准，不受 pnpm --filter 的 cwd 影响。
 */
function resolveWorkspace(): string {
  const raw = process.env.WORKSPACE?.trim();
  if (!raw) return process.cwd();
  return isAbsolute(raw) ? raw : resolve(envDir ?? process.cwd(), raw);
}

const workspace = resolveWorkspace();

const info = {
  model: process.env.MODEL || 'deepseek-chat',
  baseUrl: process.env.BASE_URL,
  toolCount: getBuiltinTools().length + mcpTools.length + 4, // +4 for subagent tools
  persisted,
  project: workspace,
};

/**
 * 单个会话的 agent 工厂。
 *
 * 会话实例、事件路由与生命周期统一由 RuntimeHost 持有；这里只装配 CLI 专属环境
 * （LLM 配置、工具与 MCP、TUI 提示词、权限模式、历史压缩阈值）。
 */
function createPlainAgent(sessionId: string): PlainAgent {
  const llmConfig = {
    provider: 'openai' as const,
    apiKey: process.env.API_KEY!,
    model: info.model,
    baseUrl: info.baseUrl,
  };

  return new PlainAgent({
    llm: llmConfig,
    tools: [...getBuiltinTools(), ...mcpTools],
    enableSubagents: true,
    subagentConfig: {
      maxConcurrency: 3,
      maxDepth: 2,
    },
    storage,
    taskStore,
    sessionId,
    systemPrompt: TUI_SYSTEM_PROMPT,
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

// 编排器按需反查会话实例，因此 host 先声明、在编排器之后赋值
let host: RuntimeHost;

const taskOrchestrator = new TaskOrchestrator({
  taskStore,
  sessionStorage: storage,
  workerId: `cli-${process.pid}`,
  workspaceRoot: workspace,
  // 编排器需要 PlainAgent 的 runTurn/resume；会话实例由 RuntimeHost 统一持有
  createAgent: (sessionId) => host.getOrCreateAgent(sessionId) as PlainAgent,
  prepareAgent: (agent) => agent.loadHistory().then(() => undefined),
});

// 会话/事件/任务/工作区全部收口到共享宿主，TUI 只做渲染
host = new RuntimeHost({
  storage,
  createAgent: (sessionId) => createPlainAgent(sessionId),
  defaultWorkspace: () => workspace,
  runTask: (sessionId, task, taskId, agent) =>
    taskOrchestrator.run(sessionId, task, taskId, agent as PlainAgent, { verification }),
  cancelTask: async (sessionId, taskId) => {
    if (taskId) {
      await taskOrchestrator.cancel(taskId);
    } else {
      await taskOrchestrator.cancelSession(sessionId);
    }
  },
});

// ---- 启动参数 ----
const argv = process.argv.slice(2);
const flagValue = (name: string): string | undefined => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.split('=')[1];
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
  return undefined;
};

/** 可重复参数：--verify "cmd" / --verify="cmd" */
const flagValues = (name: string): string[] => {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === `--${name}` && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      values.push(argv[++i]);
    } else if (arg.startsWith(`--${name}=`)) {
      values.push(arg.slice(name.length + 3));
    }
  }
  return values;
};

const verifyCommands = flagValues('verify');
const verification: TaskVerificationPolicy | undefined = verifyCommands.length === 0
  ? undefined
  : {
      mode: 'required',
      timeoutMs: Number(flagValue('verify-timeout') ?? 120_000),
      checks: verifyCommands.map((command, index) => ({
        kind: 'command' as const,
        name: `verify-${index + 1}`,
        command,
      })),
    };

async function main(): Promise<void> {
  // 子命令：skill
  if (argv[0] === 'skill') {
    const { handleSkillCommand } = await import('./commands/skill');
    await handleSkillCommand(argv.slice(1));
    return;
  }

  // 子命令：task（长任务观察/恢复/取消/审批）
  if (argv[0] === 'task') {
    const needsModel = argv[1] === 'resume' ||
      ((argv[1] === 'approve' || argv[1] === 'reject' || argv[1] === 'answer') &&
        !argv.includes('--no-resume'));
    if (needsModel) requireApiKey();
    const { handleTaskCommand } = await import('./commands/task');
    await handleTaskCommand(argv.slice(1), {
      taskStore,
      createOrchestrator: () => taskOrchestrator,
      dbPath,
    });
    (storage as { close?: () => void }).close?.();
    return;
  }

  // 加载 MCP 工具
  await loadMcp();

  // --sessions：列出会话并退出
  if (argv.includes('--sessions')) {
    const sessions = await host.listSessions();
    if (sessions.length === 0) {
      console.log('没有会话记录。');
    } else {
      console.log('会话列表:');
      for (const s of sessions) {
        console.log(`  ${s.id.slice(0, 8)}  ${s.title || '(未命名)'}  ${new Date(s.updatedAt).toLocaleString()}`);
      }
    }
    await mcpCleanup?.();
    process.exit(0);
  }

  // 交互式 TUI 需要模型凭据
  requireApiKey();

  let sessionId: string | undefined;
  const resumeId = flagValue('resume');
  const isContinue = argv.includes('--continue');
  if (resumeId) {
    sessionId = resumeId;
  } else if (isContinue) {
    const sessions = await host.listSessions();
    const recent = sessions.sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (recent) {
      sessionId = recent.id;
    } else {
      console.log('没有历史会话，将开启新会话。');
    }
  }

  let inkInstance: ReturnType<typeof render> | undefined;
  let recovered = false;
  const startApp = (sid?: string, opts?: { echoHistory?: boolean }) => {
    if (inkInstance) {
      inkInstance.unmount();
      // \x1B[2J 擦屏幕 / \x1B[3J 擦 scrollback / \x1B[H 光标归位
      process.stdout.write('\x1B[2J\x1B[3J\x1B[H');
    }
    inkInstance = render(
      <App
        host={host}
        info={info}
        sessionId={sid}
        echoHistory={opts?.echoHistory}
        onSwitchSession={(nextSid) => startApp(nextSid)}
        onClearScreen={() => startApp(sid, { echoHistory: false })}
        onReady={() => {
          // 等 UI 订阅完事件再恢复，避免恢复任务的进度事件丢失
          if (recovered) return;
          recovered = true;
          void taskOrchestrator.recover().catch((error) => {
            console.error('Failed to recover persisted tasks:', error);
          });
        }}
      />,
    );
  };
  startApp(sessionId);

  // 清理 MCP 连接与 agent 实例（进程退出时；后台进程由 agent.destroy 统一终止）
  const shutdown = () => {
    taskOrchestrator.shutdown();
    host.destroy();
    void mcpCleanup?.();
  };
  process.on('exit', shutdown);
  process.on('SIGINT', async () => {
    shutdown();
    await mcpCleanup?.();
    process.exit(0);
  });
}

void main();
