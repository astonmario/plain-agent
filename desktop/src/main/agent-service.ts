/**
 * Agent 服务封装
 * 在主进程中实例化并管理 PlainAgent 生命周期
 * 支持多会话（每个会话一个 PlainAgent 实例），SQLite 持久化
 */

import {
  PlainAgent,
  RuntimeHost,
  SQLiteStorage,
  TaskOrchestrator,
  getBuiltinTools,
  loadMcpTools,
  loadProjectMcp,
  applyProxyConfig,
} from '@plain-agent/domain';
import type {
  AgentEvent,
  ChatMessage,
  LLMConfig,
  Session,
  TaskApprovalRecord,
  TaskRecord,
  TaskStore,
  Tool,
  McpServerConfig,
  TaskVerificationPolicy,
} from '@plain-agent/domain';
import { createSkillDiscovery, installRemoteSkill } from '@plain-agent/domain';
import type { RemoteSkill, RemoteSkillDetail, SkillInstallOptions } from '@plain-agent/domain';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { resolve, join } from 'path';
import { randomUUID } from 'crypto';
import { app } from 'electron';
import { SettingsStore } from './settings-store.js';
import type {
  AppSettings,
  RemoteSkillSummary,
  RemoteSkillDetail as DesktopRemoteSkillDetail,
  SessionEvent,
  TaskActionResult,
  TaskDetail,
} from '../shared/desktop-api.js';
import * as yaml from 'js-yaml';

/**
 * 加载 .env 文件到 process.env
 * 依次尝试：进程 cwd（根目录启动时）→ 仓库根目录（monorepo 下从 desktop 包启动时）→ userData 目录（生产环境）
 */
export function loadEnv(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    // pnpm --filter 启动时 cwd 是 desktop/，仓库根目录的 .env 在上一级
    join(app.getAppPath(), '..', '.env'),
    join(app.getPath('userData'), '.env'),
  ];

  for (const envPath of candidates) {
    if (!existsSync(envPath)) continue;
    try {
      const content = readFileSync(envPath, 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIndex = trimmed.indexOf('=');
        if (eqIndex === -1) continue;
        const key = trimmed.slice(0, eqIndex).trim();
        const value = trimmed.slice(eqIndex + 1).trim();
        if (key && !process.env[key]) {
          process.env[key] = value;
        }
      }
    } catch (error) {
      console.error(`加载 .env 失败: ${envPath}`, error);
    }
  }
}

/**
 * 从配置构建 LLM 配置
 */
function buildLLMConfigFromSettings(settings: AppSettings): LLMConfig {
  return {
    provider: 'openai',
    apiKey: settings.apiKey,
    model: settings.model,
    baseUrl: settings.baseUrl,
    maxTokens: settings.maxTokens,
  };
}

export class AgentService {
  private storage: SQLiteStorage;
  private taskStore: TaskStore;
  private taskOrchestrator: TaskOrchestrator;
  private settingsStore: SettingsStore;
  private settings: AppSettings;
  /** 会话/工作区/事件/运行的共享宿主层 */
  private host!: RuntimeHost;
  private mcpTools: Tool[] = [];
  private mcpCleanup: (() => Promise<void>) | null = null;
  private userDataDir: string;
  /** 默认工作区路径缓存，避免反复探测/创建目录 */
  private defaultWorkspaceCache: string | null = null;

  constructor() {
    // 加载环境变量（作为 fallback 层）
    loadEnv();

    // SQLite 持久化到 userData 目录
    // 开发环境使用独立子目录，避免和生产环境数据混淆
    this.userDataDir = app.getPath('userData');
    if (process.env.ELECTRON_IS_DEV === 'true') {
      this.userDataDir = join(this.userDataDir, 'dev');
    }
    mkdirSync(this.userDataDir, { recursive: true });
    const dbPath = join(this.userDataDir, 'plain-agent.db');
    this.storage = new SQLiteStorage(dbPath);
    this.taskStore = this.storage.getTaskStore();

    // 加载用户配置（settings.json > .env > 默认值）
    this.settingsStore = new SettingsStore(this.userDataDir);
    this.settings = this.settingsStore.load();

    this.taskOrchestrator = new TaskOrchestrator({
      taskStore: this.taskStore,
      sessionStorage: this.storage,
      workerId: `desktop-${process.pid}`,
      // Read lazily so switching workspaces applies to later verifications.
      workspaceRoot: () => this.host.getWorkspace()?.path ?? this.defaultWorkspacePath(),
      createAgent: (sessionId) => this.host.getOrCreateAgent(sessionId) as PlainAgent,
      prepareAgent: (agent) => agent.loadHistory().then(() => undefined),
    });

    // 会话/工作区/事件/运行状态统一交给 RuntimeHost
    this.host = new RuntimeHost({
      storage: this.storage,
      createAgent: (sessionId) => this.createAgent(sessionId),
      defaultWorkspace: () => this.defaultWorkspacePath(),
      runTask: (sessionId, task, taskId, agent) =>
        this.taskOrchestrator.run(sessionId, task, taskId, agent as PlainAgent, {
          verification: this.buildVerificationPolicy(),
        }),
      cancelTask: async (sessionId, taskId) => {
        if (taskId) {
          await this.taskOrchestrator.cancel(taskId);
        } else {
          await this.taskOrchestrator.cancelSession(sessionId);
        }
      },
    });

    void this.loadMcp().then(() => this.taskOrchestrator.recover()).catch((error) => {
      console.error('Failed to recover persisted tasks:', error);
    });
  }

  /**
   * 加载 MCP 工具
   */
  private async loadMcp(): Promise<void> {
    try {
      const mcpConfigPath = join(this.userDataDir, 'mcp.yaml');
      let mcpConfig: Record<string, McpServerConfig> = {};

      if (existsSync(mcpConfigPath)) {
        const content = readFileSync(mcpConfigPath, 'utf-8');
        mcpConfig = (yaml.load(content) as Record<string, McpServerConfig>) || {};
      }

      if (Object.keys(mcpConfig).length > 0) {
        console.log('[MCP] 加载 MCP 服务器...');
        const mcpManager = await loadMcpTools(mcpConfig);
        this.mcpTools = mcpManager.tools;
        this.mcpCleanup = mcpManager.cleanup;
        console.log(`[MCP] 已加载 ${this.mcpTools.length} 个 MCP 工具`);
      }
    } catch (err) {
      console.warn('[MCP] 加载失败:', (err as Error).message);
      this.mcpTools = [];
      this.mcpCleanup = null;
    }
  }

  /**
   * 重新加载 MCP 配置
   */
  async reloadMcp(): Promise<void> {
    // 清理旧连接
    if (this.mcpCleanup) {
      await this.mcpCleanup();
      this.mcpCleanup = null;
    }
    this.mcpTools = [];

    // 重新加载
    await this.loadMcp();

    // 重新创建所有 agent 实例以使用新工具
    const sessions = this.host.sessionIds();
    this.host.resetAgents();
    for (const sid of sessions) {
      this.host.getOrCreateAgent(sid);
    }
  }

  /**
   * 创建指定会话的 agent 实例
   */
  private createAgent(sessionId: string): PlainAgent {
    // 应用代理配置（每次创建 agent 时应用，支持运行时修改）
    applyProxyConfig(this.settings.proxy, this.settings.noProxy);

    const llmConfig = buildLLMConfigFromSettings(this.settings);

    const agent = new PlainAgent({
      llm: llmConfig,
      tools: [...getBuiltinTools(), ...this.mcpTools],
      enableSubagents: true,
      subagentConfig: {
        maxConcurrency: 3,
        maxDepth: 2,
      },
      storage: this.storage,
      taskStore: this.taskStore,
      sessionId,
      permissionMode: this.settings.permissionMode,
      maxIterations: 150,
      // 文件工具的默认基准与写边界；会话切换后动态取值
      workspaceRoot: () => this.host.getWorkspace()?.path ?? this.defaultWorkspacePath(),
      historyManagement: {
        enabled: true,
        maxTokens: 200_000,
        compressionThreshold: 150_000,
        aggressiveThreshold: 180_000,
        maxToolOutputLength: 1000,
        keepRecentMessages: 10,
      },
    });

    // 事件订阅与会话登记由 RuntimeHost 统一处理
    return agent;
  }

  /** 当前会话的 agent（无会话时兜底创建） */
  private requireAgent(): PlainAgent {
    const sessionId = this.host.ensureSession();
    return this.host.getOrCreateAgent(sessionId) as PlainAgent;
  }

  /**
   * 订阅 agent 事件（带 sessionId 的帧）
   * @returns 取消订阅函数
   */
  onEvent(listener: (frame: SessionEvent) => void): () => void {
    return this.host.onEvent(listener);
  }

  // ============ 会话管理 ============

  /** 列出所有会话（默认工作区不落库，统一归一化为 undefined，便于按工作区分组） */
  async listSessions(): Promise<Session[]> {
    return this.host.listSessions();
  }

  /** 创建新会话：显式工作区才绑定路径，默认工作区存 null */
  async createSession(title: string): Promise<Session> {
    return this.host.createSession(title);
  }

  /** 切换到指定会话（自动加载历史与它自己的工作区） */
  async switchSession(sessionId: string): Promise<number> {
    return this.host.switchSession(sessionId);
  }

  /** 重命名会话 */
  async renameSession(sessionId: string, newTitle: string): Promise<void> {
    await this.host.renameSession(sessionId, newTitle);
  }

  /** 删除会话 */
  async deleteSession(sessionId: string): Promise<void> {
    await this.host.deleteSession(sessionId);
  }

  /** 获取当前会话 ID */
  getSessionId(): string {
    return this.host.ensureSession();
  }

  // ============ 长任务面板（P3-E）============

  /** 最近的任务，按更新时间倒序。 */
  async listTasks(limit = 50): Promise<TaskRecord[]> {
    const tasks = await this.taskStore.listTasks();
    return tasks
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(limit, 200)));
  }

  /** 任务详情：任务 + 事件 + 进程 + 验证 + 审批。 */
  async getTaskDetail(taskId: string): Promise<TaskDetail | null> {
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

  /**
   * 审批决策：落库 -> 登记唤醒 -> 异步唤醒任务。
   * 唤醒可能跑很久（会继续执行模型），所以不阻塞 IPC 返回。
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
      decidedBy: 'desktop',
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

    const targetTask = await this.taskStore.getTask(approval.taskId);
    void this.taskOrchestrator.resume(approval.taskId).catch(error => {
      if (!targetTask) return;
      this.emitEvent(targetTask.sessionId, {
        type: 'error',
        error: {
          name: 'TaskError',
          message: error instanceof Error ? error.message : String(error),
        },
        timestamp: Date.now(),
      });
    });
    return { ok: true, taskId: approval.taskId };
  }

  async cancelTask(taskId: string): Promise<boolean> {
    return this.taskOrchestrator.cancel(taskId);
  }

  /** 手动恢复：异步推进，不阻塞界面。 */
  async resumeTask(taskId: string): Promise<TaskActionResult> {
    const task = await this.taskStore.getTask(taskId);
    if (!task) return { ok: false, message: '任务不存在' };
    if (task.status === 'completed' || task.status === 'cancelled') {
      return { ok: false, message: `任务已是终态（${task.status}）`, taskId };
    }
    void this.taskOrchestrator.resume(taskId).catch(error => {
      this.emitEvent(task.sessionId, {
        type: 'error',
        error: {
          name: 'TaskError',
          message: error instanceof Error ? error.message : String(error),
        },
        timestamp: Date.now(),
      });
    });
    return { ok: true, taskId };
  }

  /** 广播一个事件（用于任务操作的错误提示）。 */
  private emitEvent(sessionId: string, event: AgentEvent): void {
    this.host.dispatch(sessionId, event);
  }

  // ============ 任务操作（委托给当前会话）============

  /** 提交任务（按 session 隔离；同一会话串行，不同会话可并行） */
  async submit(sessionId: string, task: string, taskId?: string): Promise<string> {
    // 首次对话后用第一个问题自动命名会话（fire-and-forget）
    this.maybeAutoRenameSession(sessionId, task);
    return this.host.submit(sessionId, task, taskId);
  }

  /** settings.verification -> 任务验证策略；关闭或缺命令时返回 undefined */
  private buildVerificationPolicy(): TaskVerificationPolicy | undefined {
    const settings = this.settings.verification;
    if (!settings || settings.mode !== 'required') return undefined;
    const checks = settings.checks
      .filter(check => check.command.trim().length > 0)
      .map((check, index) => ({
        kind: 'command' as const,
        name: check.name.trim() || `verify-${index + 1}`,
        command: check.command,
      }));
    if (checks.length === 0) return undefined;
    return { mode: 'required', checks };
  }

  /**
   * 首次对话后自动命名：会话标题仍为默认值时，用第一条用户消息命名
   */
  private async maybeAutoRenameSession(sessionId: string, firstMessage: string): Promise<void> {
    try {
      const sessions = await this.storage.listSessions();
      const session = sessions.find((s) => s.id === sessionId);
      if (!session) return;
      // 已有自定义标题则不覆盖
      if (session.title && session.title !== '新会话') return;

      const title = firstMessage.replace(/\s+/g, ' ').trim().slice(0, 30);
      if (!title) return;

      await this.storage.renameSession(sessionId, title);
    } catch (error) {
      console.error('自动命名会话失败:', error);
    }
  }

  /**
   * 停止任务。
   * - 传 sessionId：只停该会话；
   * - 再传 taskId：只停该任务；
   * - 都不传：停止所有会话中正在运行的任务（应用退出兜底）。
   *
   * RuntimeHost 内部同时做 orchestrator 取消与 agent.abort 兜底。
   */
  stop(sessionId?: string, taskId?: string): void {
    this.host.stop(sessionId, taskId);
  }

  /** 获取运行中的任务 ID（传 sessionId 则只查该会话） */
  getRunningTasks(sessionId?: string): string[] {
    return this.host.getRunningTasks(sessionId);
  }

  /** 获取消息历史 */
  getMessages(full = false): ChatMessage[] {
    return this.requireAgent().getMessages(full);
  }

  /** 获取历史使用情况 */
  getHistoryUsage() {
    return this.requireAgent().getHistoryUsage();
  }

  /** 加载当前会话历史 */
  async loadHistory(): Promise<number> {
    return this.requireAgent().loadHistory();
  }

  /** 手动压缩历史 */
  async compressHistory(quick = false): Promise<void> {
    await this.requireAgent().compressHistory(quick);
  }

  /** 获取当前配置（含是否已配置 API Key 的简略信息） */
  getConfig() {
    return {
      model: this.settings.model,
      baseUrl: this.settings.baseUrl,
      hasApiKey: Boolean(this.settings.apiKey),
      permissionMode: this.settings.permissionMode,
    };
  }

  /** 获取完整配置（用于设置页展示） */
  getSettings(): AppSettings {
    return { ...this.settings };
  }

  /**
   * 更新配置
   * 保存到 settings.json，并重建所有 agent（LLM 配置变化需要重建）
   */
  async updateSettings(settings: AppSettings): Promise<void> {
    // 保存配置
    this.settings = { ...settings };
    this.settingsStore.save(this.settings);

    // 默认文件夹只影响之后新建的会话；当前会话保持自己的绑定
    this.defaultWorkspaceCache = null;
    const oldSessionId = this.host.getSessionId();
    this.host.resetAgents();

    // 重建当前会话（如果存在）并恢复历史
    if (oldSessionId) {
      await this.host.switchSession(oldSessionId);
    }
  }

  // ============ MCP 管理 ============

  /**
   * 获取 MCP 配置
   */
  getMcpConfig(): Record<string, McpServerConfig> {
    try {
      const mcpConfigPath = join(this.userDataDir, 'mcp.yaml');
      if (!existsSync(mcpConfigPath)) {
        return {};
      }
      const content = readFileSync(mcpConfigPath, 'utf-8');
      return (yaml.load(content) as Record<string, McpServerConfig>) || {};
    } catch (err) {
      console.error('[MCP] 读取配置失败:', err);
      return {};
    }
  }

  /**
   * 保存 MCP 配置
   */
  async saveMcpConfig(config: Record<string, McpServerConfig>): Promise<void> {
    try {
      const mcpConfigPath = join(this.userDataDir, 'mcp.yaml');
      const content = yaml.dump(config);
      writeFileSync(mcpConfigPath, content, 'utf-8');
      console.log('[MCP] 配置已保存');
    } catch (err) {
      console.error('[MCP] 保存配置失败:', err);
      throw err;
    }
  }

  /**
   * 获取已加载的 MCP 工具列表
   */
  getMcpTools(): Array<{ name: string; description: string }> {
    return this.mcpTools.map(t => ({
      name: t.name,
      description: t.description,
    }));
  }

  /**
   * 获取 MCP 工具数量
   */
  getMcpToolCount(): number {
    return this.mcpTools.length;
  }

  // ============ 技能发现 ============

  /**
   * 搜索远程技能
   */
  async searchRemoteSkills(query: string): Promise<RemoteSkillSummary[]> {
    const client = createSkillDiscovery(this.settings.githubToken);
    const result = await client.search(query, { limit: 20 });
    return result.skills.map(skill => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      author: skill.author,
      source: skill.source,
      sourceUrl: skill.sourceUrl,
      stars: skill.stars,
      topics: skill.topics,
      installable: skill.installable,
    }));
  }

  /**
   * 获取远程技能详情
   */
  async getRemoteSkillDetail(id: string): Promise<DesktopRemoteSkillDetail> {
    const client = createSkillDiscovery(this.settings.githubToken);
    const detail = await client.getDetail(id);
    return {
      id: detail.id,
      name: detail.name,
      description: detail.description,
      author: detail.author,
      source: detail.source,
      sourceUrl: detail.sourceUrl,
      stars: detail.stars,
      topics: detail.topics,
      installable: detail.installable,
      readme: detail.readme,
    };
  }

  /**
   * 安装远程技能
   */
  async installRemoteSkill(id: string, target: 'global' | 'project'): Promise<{ ok: boolean; message: string }> {
    const client = createSkillDiscovery(this.settings.githubToken);
    const detail = await client.getDetail(id);

    const options: SkillInstallOptions = {
      target,
      projectDir: target === 'project' ? this.host.getWorkspace()?.path : undefined,
    };

    const result = await installRemoteSkill(detail, options);
    return {
      ok: result.ok,
      message: result.message,
    };
  }

  // ============ 工作区管理 ============

  /**
   * 默认工作区路径：
   * 1. 设置里的 defaultWorkspace 且目录存在；
   * 2. 否则用「文档/plain-agent-default-workspace」（与 DeepSeek Harness 的做法一致），
   *    不存在时自动创建。这样工具永远不会退回到应用启动目录。
   */
  private defaultWorkspacePath(): string {
    if (this.defaultWorkspaceCache) return this.defaultWorkspaceCache;

    const configured = this.settings.defaultWorkspace;
    if (configured && existsSync(configured)) {
      this.defaultWorkspaceCache = configured;
      return configured;
    }

    // 首选「文档/plain-agent-default-workspace」，与 DeepSeek Harness 一致
    const preferred = join(app.getPath('documents'), 'plain-agent-default-workspace');
    try {
      mkdirSync(preferred, { recursive: true });
      this.defaultWorkspaceCache = preferred;
      return preferred;
    } catch (error) {
      console.error('创建默认工作区失败，回退到 userData:', error);
    }

    // 受限环境（无文档目录写权限）下回退到 userData/workspace
    const fallback = join(this.userDataDir, 'workspace');
    try {
      mkdirSync(fallback, { recursive: true });
    } catch (error) {
      console.error('创建回退工作区失败:', error);
    }
    this.defaultWorkspaceCache = fallback;
    return fallback;
  }

  /**
   * 获取当前工作区
   */
  getWorkspace(): { path: string; name: string } | null {
    return this.host.getWorkspace();
  }

  /**
   * 设置工作区：更新当前会话的绑定并持久化
   */
  async setWorkspace(path: string): Promise<{ path: string; name: string }> {
    return this.host.setWorkspace(path);
  }

  /**
   * 清除当前会话的工作区绑定，回到默认文件夹
   */
  async clearWorkspace(): Promise<void> {
    await this.host.clearWorkspace();
  }

  /** 销毁服务 */
  destroy(): void {
    this.taskOrchestrator.shutdown();
    this.host.destroyIdle();

    // 清理 MCP 连接
    if (this.mcpCleanup) {
      void this.mcpCleanup();
    }
  }
}
