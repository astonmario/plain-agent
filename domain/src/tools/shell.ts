/**
 * Shell 解析
 * Windows 上查找 Git Bash（bash.exe），POSIX 用 /bin/sh
 */

import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export const SYSTEM_GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

/** Windows Git Bash 探测候选：扫描 PATH 环境变量。 */
export function windowsGitBashCandidates(): string[] {
  const out: string[] = [];
  for (const raw of (process.env.PATH ?? '').split(';')) {
    const base = raw.trim().replace(/[/\\]+$/, '');
    if (!base || !isAbsolute(base)) continue;
    out.push(join(base, 'bash.exe'));
    out.push(join(base, 'sh.exe'));
    out.push(join(base, 'bin', 'bash.exe'));
    out.push(join(base, 'usr', 'bin', 'bash.exe'));
    out.push(join(base, '..', 'bin', 'bash.exe'));
    out.push(join(base, '..', 'usr', 'bin', 'bash.exe'));
  }
  return out;
}

/** Windows 的 System32\bash.exe 是 WSL 启动器；没装发行版时不可用，放到最后兜底。 */
function isWslBash(path: string): boolean {
  const normalized = path.replace(/\//g, '\\').toLowerCase();
  return normalized === 'c:\\windows\\system32\\bash.exe'
    || normalized === 'c:\\windows\\syswow64\\bash.exe';
}

/** Windows bash 候选序（优先完整 GNU 工具链）。 */
export function bashCandidates(gitBashPath?: string): string[] {
  const detected = process.platform === 'win32' ? windowsGitBashCandidates() : [];
  const all = [
    gitBashPath,
    SYSTEM_GIT_BASH,
    ...detected,
    process.env.PLAIN_AGENT_BASH_PATH,
    '/bin/bash',
    '/bin/sh',
  ].filter((x): x is string => !!x);

  const unique = [...new Set(all)];
  // Git Bash 优先，WSL 的 System32\bash.exe 兜底
  const native = unique.filter((candidate) => !isWslBash(candidate));
  const wsl = unique.filter((candidate) => isWslBash(candidate));

  return [...native, ...wsl].filter((x) => existsSync(x));
}

/** 解析执行 shell：Windows 找 bash.exe，POSIX 用 /bin/sh。 */
export function resolveShell(
  cwd: string,
  gitBashPath?: string
): { binary: string; cwd: string } {
  if (process.platform !== 'win32') return { binary: '/bin/sh', cwd };
  const binary = bashCandidates(gitBashPath)[0];
  if (!binary) {
    throw new Error(
      'Windows 未找到 Git Bash（请安装 Git for Windows，或设置 gitBashPath）'
    );
  }
  return { binary, cwd };
}
