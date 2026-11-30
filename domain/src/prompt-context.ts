/**
 * 系统提示词组合层
 *
 * 现状的问题不是"通用还是编程"，而是 `config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT`
 * 是**整体替换**语义：想加一点东西就得复制整份提示词，复制几次之后必然分叉成
 * 「通用版 / 编程版」。
 *
 * 这里把提示词拆成「基础人设 + 可追加的上下文段」：
 *   - 基础人设不动（DEFAULT_SYSTEM_PROMPT 或调用方传入的 systemPrompt）
 *   - 上下文段是纯加法，没有内容就一个字节都不加
 *   - 段落顺序固定，拼接结果在同一个会话里稳定，provider 的前缀缓存不会被打掉
 *
 * 默认只多一小段「运行环境」——那是事实，不是人设。关掉它（environment: false）
 * 拼出来的 prompt 与改动前逐字节相同。
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { arch, cpus, platform, release } from 'node:os';
import type { PromptContextConfig, PromptSection } from './types';

// ============ 环境快照 ============

export interface EnvironmentSnapshot {
  /** YYYY-MM-DD */
  date: string;
  /** 周一 / 周二 … */
  weekday: string;
  timezone: string;
  /** windows / linux / darwin */
  osPlatform: string;
  osName: string;
  osRelease: string;
  arch: string;
  nodeVersion: string;
  /** 工作区根（绝对路径） */
  workspace: string;
  /** 进程当前目录；与 workspace 不同时才会显示 */
  cwd: string;
  /** bash 工具实际会用的 shell；探测不到为 null */
  shell: string | null;
  /** 当前 git 分支；非仓库或 git 不可用为 null */
  gitBranch: string | null;
  hasUncommittedChanges: boolean;
  /** pnpm / npm / yarn / bun；没有锁文件为 null */
  packageManager: string | null;
  cpuCount: number;
}

const OS_NAMES: Record<string, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
  freebsd: 'FreeBSD',
  openbsd: 'OpenBSD',
  sunos: 'SunOS',
  aix: 'AIX',
};

function safeTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function formatDate(now: Date, timezone: string): { date: string; weekday: string } {
  try {
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const weekday = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      weekday: 'long',
    }).format(now);
    return { date, weekday };
  } catch {
    return { date: now.toISOString().slice(0, 10), weekday: '' };
  }
}

/** 跑一个短命命令并取第一行输出；超时/失败返回 null */
function tryExec(command: string, args: string[], cwd: string): string | null {
  try {
    const out = execFileSync(command, args, {
      cwd,
      timeout: 800,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      encoding: 'utf8',
    });
    const line = out.split('\n')[0]?.trim();
    return line ? line : null;
  } catch {
    return null;
  }
}

/** 探测 bash 工具会用的 shell（不抛异常：没装 Git Bash 时返回 null） */
function detectShell(): string | null {
  if (process.platform !== 'win32') return '/bin/sh';
  const candidates = [
    process.env.PLAIN_AGENT_BASH_PATH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    process.env.PATH?.split(';')
      .filter((part) => part && part.includes('Git'))
      .map((part) => join(part.trim(), 'bash.exe'))
      .find((candidate) => existsSync(candidate)),
  ].filter((item): item is string => Boolean(item));

  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function detectPackageManager(workspace: string): string | null {
  const locks: Array<[string, string]> = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['pnpm-workspace.yaml', 'pnpm'],
    ['package-lock.json', 'npm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
  ];
  // monorepo 里锁文件通常在仓库根，工作区可能指向子包，所以向上找几层
  let dir = workspace;
  for (let depth = 0; depth <= 3; depth += 1) {
    for (const [file, name] of locks) {
      if (existsSync(join(dir, file))) return name;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * 采集当前环境。默认每个 agent 实例只采一次（构造时），
 * 这样同一会话里的 system prompt 保持稳定，不会因为跨过午夜或切了分支就变。
 */
export function collectEnvironment(options: {
  workspace: string;
  cwd?: string;
  now?: Date;
}): EnvironmentSnapshot {
  const timezone = safeTimezone();
  const { date, weekday } = formatDate(options.now ?? new Date(), timezone);
  // 归一化：工作区可能来自 cwd + '/domain' 这种拼接，避免出现正反斜杠混用
  const workspace = resolve(options.workspace);
  const branch = tryExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], workspace);
  const dirty = tryExec('git', ['status', '--porcelain'], workspace);

  return {
    date,
    weekday,
    timezone,
    osPlatform: platform(),
    osName: OS_NAMES[platform()] ?? platform(),
    osRelease: release(),
    arch: arch(),
    nodeVersion: process.version,
    workspace,
    cwd: options.cwd ?? process.cwd(),
    shell: detectShell(),
    gitBranch: branch && branch !== 'HEAD' ? branch : null,
    hasUncommittedChanges: Boolean(dirty),
    packageManager: detectPackageManager(workspace),
    cpuCount: cpus().length,
  };
}

// ============ 渲染 ============

/**
 * 渲染环境段。刻意只放**会话级常量**：日期精确到天、不含时钟、不含随机量。
 * 一旦掺进秒级时间戳，每一轮 system prompt 都会变，前缀缓存全废。
 */
export function renderEnvironmentBlock(env: EnvironmentSnapshot): string {
  const lines: string[] = [];
  const when = env.weekday ? `${env.date} ${env.weekday}` : env.date;
  lines.push(`- 当前日期：${when}（时区 ${env.timezone}）`);
  lines.push(
    `- 操作系统：${env.osName} ${env.osRelease}（${env.arch}），Node ${env.nodeVersion}`,
  );
  lines.push(`- 工作区：${env.workspace}`);
  if (env.cwd && env.cwd !== env.workspace) {
    lines.push(`- 进程当前目录：${env.cwd}`);
  }
  if (env.shell) {
    lines.push(`- Shell：${env.shell}（bash 工具通过它执行命令）`);
  } else {
    lines.push('- Shell：未探测到 bash，bash 工具可能不可用');
  }
  if (env.gitBranch) {
    lines.push(
      `- Git 分支：${env.gitBranch}${env.hasUncommittedChanges ? '（有未提交改动）' : ''}`,
    );
  } else {
    lines.push('- Git：当前目录不是 git 仓库或 git 不可用');
  }
  if (env.packageManager) {
    lines.push(`- 包管理器：${env.packageManager}`);
  }
  if (env.osPlatform === 'win32') {
    lines.push('- 路径：Windows 路径分隔符为 \\，多数工具同时接受 /');
  }
  return lines.join('\n');
}

// ============ 组合 ============

export interface BuildPromptOptions {
  /** 基础人设，原样保留 */
  base: string;
  /** 按顺序追加的段；空内容的段会被跳过 */
  sections: PromptSection[];
}

/** 基础人设 + 若干可追加段。没有段时返回值与 base 逐字节相同。 */
export function buildSystemPrompt(options: BuildPromptOptions): string {
  const base = options.base.trimEnd();
  const parts: string[] = [base];
  for (const section of options.sections) {
    const body = section.content.trim();
    if (!body) continue;
    parts.push(section.title ? `## ${section.title}\n${body}` : body);
  }
  return parts.length === 1 ? base : parts.join('\n\n');
}

export const ENVIRONMENT_SECTION_TITLE = '运行环境';

/**
 * 按配置组装要追加的段落。
 * 顺序固定：环境 → 调用方传入的 sections（顺序即数组顺序）。
 */
export function resolvePromptSections(
  config: PromptContextConfig | undefined,
  workspace: string,
): PromptSection[] {
  const sections: PromptSection[] = [];

  if (config?.environment !== false) {
    try {
      const env = collectEnvironment({ workspace });
      sections.push({
        id: 'environment',
        title: ENVIRONMENT_SECTION_TITLE,
        content: renderEnvironmentBlock(env),
      });
    } catch {
      // 环境探测失败不影响对话：不加这一段就是了
    }
  }

  for (const [index, section] of (config?.sections ?? []).entries()) {
    if (!section || typeof section.content !== 'string') continue;
    sections.push({
      id: section.id || `section-${index}`,
      title: section.title,
      content: section.content,
    });
  }

  return sections;
}

/** 一次性算好最终 system prompt */
export function composeSystemPrompt(
  base: string,
  config: PromptContextConfig | undefined,
  workspace: string,
): string {
  return buildSystemPrompt({ base, sections: resolvePromptSections(config, workspace) });
}
