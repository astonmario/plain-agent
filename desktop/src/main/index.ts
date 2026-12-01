/**
 * Electron 主进程入口
 * 创建窗口、注册 IPC、管理 Agent 服务
 */

import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron';
import { join } from 'path';
import {
  createUserSkill,
  deleteUserSkill,
  listUserSkills,
  readUserSkill,
  submitInteractionAnswer,
  updateUserSkill,
} from '@plain-agent/domain';
import { AgentService } from './agent-service.js';

// 本地调试用：部分 Windows 环境（如 Insider 预览版）下默认 userData 目录会导致
// Electron 启动崩溃，可通过 PLAIN_AGENT_USER_DATA 指定一个可用目录来规避。
const userDataOverride = process.env.PLAIN_AGENT_USER_DATA;
if (userDataOverride) {
  app.setPath('userData', userDataOverride);
}

let mainWindow: BrowserWindow | null = null;
let agentService: AgentService | null = null;

/**
 * 创建主窗口
 */
function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    title: 'Plain Agent',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show();
  });

  // 外部链接用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: 'deny' };
  });

  // 开发环境加载 dev server，生产环境加载打包文件
  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/**
 * 注册所有 IPC handlers
 */
function registerIpcHandlers(): void {
  if (!agentService) return;

  // 任务相关
  ipcMain.handle('agent:submit', async (_e, sessionId: string, task: string, taskId?: string) => {
    return agentService!.submit(sessionId, task, taskId);
  });

  ipcMain.handle('agent:stop', (_e, sessionId?: string, taskId?: string) => {
    agentService!.stop(sessionId, taskId);
  });

  ipcMain.handle('agent:getRunningTasks', (_e, sessionId?: string) => {
    return agentService!.getRunningTasks(sessionId);
  });

  // 长任务面板（P3-E）
  ipcMain.handle('tasks:list', (_e, limit?: number) => {
    return agentService!.listTasks(limit);
  });

  ipcMain.handle('tasks:getDetail', (_e, taskId: string) => {
    return agentService!.getTaskDetail(taskId);
  });

  ipcMain.handle('tasks:pendingApprovals', () => {
    return agentService!.listPendingApprovals();
  });

  ipcMain.handle(
    'tasks:decideApproval',
    (_e, approvalId: string, status: 'allowed' | 'denied', answer?: string[]) => {
      return agentService!.decideApproval(approvalId, status, answer);
    },
  );

  ipcMain.handle('tasks:cancel', (_e, taskId: string) => {
    return agentService!.cancelTask(taskId);
  });

  ipcMain.handle('tasks:resume', (_e, taskId: string) => {
    return agentService!.resumeTask(taskId);
  });

  // ask_question 回答：直接调 domain 的 pending 注册表（进程级单例，与 agent 实例共享）
  ipcMain.handle('agent:answerInteraction', (_e, id: string, answers: string[]) => {
    submitInteractionAnswer(id, answers);
  });

  // 会话相关
  ipcMain.handle('agent:getSessionId', () => {
    return agentService!.getSessionId();
  });

  ipcMain.handle('agent:listSessions', async () => {
    return agentService!.listSessions();
  });

  ipcMain.handle('agent:createSession', async (_e, title: string) => {
    return agentService!.createSession(title);
  });

  ipcMain.handle('agent:switchSession', async (_e, sessionId: string) => {
    return agentService!.switchSession(sessionId);
  });

  ipcMain.handle('agent:renameSession', async (_e, sessionId: string, newTitle: string) => {
    return agentService!.renameSession(sessionId, newTitle);
  });

  ipcMain.handle('agent:deleteSession', async (_e, sessionId: string) => {
    return agentService!.deleteSession(sessionId);
  });

  ipcMain.handle('agent:getMessages', (_e, full?: boolean) => {
    return agentService!.getMessages(full);
  });

  ipcMain.handle('agent:getHistoryUsage', () => {
    return agentService!.getHistoryUsage();
  });

  ipcMain.handle('agent:loadHistory', async () => {
    return agentService!.loadHistory();
  });

  ipcMain.handle('agent:compressHistory', async (_e, quick?: boolean) => {
    await agentService!.compressHistory(quick);
  });

  // 配置相关
  ipcMain.handle('agent:getConfig', () => {
    return agentService!.getConfig();
  });

  ipcMain.handle('settings:get', () => {
    return agentService!.getSettings();
  });

  ipcMain.handle('settings:update', async (_e, settings: any) => {
    await agentService!.updateSettings(settings);
  });

  // MCP 相关
  ipcMain.handle('mcp:getConfig', () => {
    return agentService!.getMcpConfig();
  });

  ipcMain.handle('mcp:saveConfig', async (_e, config) => {
    await agentService!.saveMcpConfig(config);
  });

  ipcMain.handle('mcp:reload', async () => {
    await agentService!.reloadMcp();
  });

  ipcMain.handle('mcp:getTools', () => {
    return agentService!.getMcpTools();
  });

  ipcMain.handle('mcp:getToolCount', () => {
    return agentService!.getMcpToolCount();
  });

  // 技能管理：只操作用户全局技能目录（~/.plain-agent/skills），不暴露磁盘路径给渲染端
  ipcMain.handle('skills:list', () => {
    return listUserSkills().map(({ name, description }) => ({ name, description }));
  });

  ipcMain.handle('skills:read', (_e, name: string) => {
    const skill = readUserSkill(name);
    return skill ? { name: skill.name, description: skill.description, content: skill.content } : null;
  });

  // 存在则更新、不存在则新建（upsert，由主进程裁决，避免渲染端先查再写的竞态）
  ipcMain.handle('skills:save', (_e, input: { name: string; description: string; content: string }) => {
    if (readUserSkill(input.name)) {
      return updateUserSkill(input.name, { description: input.description, content: input.content });
    }
    return createUserSkill(input);
  });

  ipcMain.handle('skills:delete', (_e, name: string) => {
    return deleteUserSkill(name);
  });

  // 技能发现
  ipcMain.handle('skills:searchRemote', async (_e, query: string) => {
    return agentService!.searchRemoteSkills(query);
  });

  ipcMain.handle('skills:getRemoteDetail', async (_e, id: string) => {
    return agentService!.getRemoteSkillDetail(id);
  });

  ipcMain.handle('skills:installRemote', async (_e, id: string, target: 'global' | 'project') => {
    return agentService!.installRemoteSkill(id, target);
  });

  // 工作区管理
  ipcMain.handle('workspace:get', () => {
    return agentService!.getWorkspace();
  });

  ipcMain.handle('workspace:select', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory'],
      title: '选择工作区目录',
      message: '选择一个项目目录作为工作区',
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    const workspacePath = result.filePaths[0];
    return agentService!.setWorkspace(workspacePath);
  });

  // 仅返回选中的目录路径（用于“默认文件夹”设置，不改变当前工作区）
  ipcMain.handle('dialog:pickFolder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory'],
      title: '选择默认文件夹',
    });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('workspace:clear', () => {
    agentService!.clearWorkspace();
  });

  // 事件转发：将 agent 事件（带 sessionId）推送到渲染进程
  agentService.onEvent((frame) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agent:event', frame);
    }
  });
}

/**
 * 应用启动
 */
app.whenReady().then(() => {
  // 初始化 Agent 服务
  agentService = new AgentService();

  // 注册 IPC
  registerIpcHandlers();

  // 创建窗口
  createWindow();

  app.on('activate', () => {
    // macOS：点击 dock 图标时重新创建窗口
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// 所有窗口关闭时退出（macOS 除外）
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// 应用退出前清理
app.on('before-quit', () => {
  agentService?.destroy();
  agentService = null;
});
