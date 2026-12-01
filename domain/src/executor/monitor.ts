/**
 * 进程树资源采样（无原生依赖的软限制）
 *
 * 没有 Job Object / cgroup 时，用操作系统查询按根 PID 汇总进程树的内存与进程数，
 * 由执行器周期性采样，超限即终止整棵树。采样失败返回 null，不据此判定超限。
 */

import { execFile } from 'node:child_process';
import type { ResourceMonitor, ResourceSample } from './types';

interface ProcRow {
  pid: number;
  ppid: number;
  /** KB */
  memoryKb: number;
}

/** 单次查询进程表的超时；避免采样本身拖住任务 */
const QUERY_TIMEOUT_MS = 3000;

function runPowerShell(script: string): Promise<string> {
  return new Promise((resolvePromise) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: QUERY_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => resolvePromise(error ? '' : stdout),
    );
  });
}

function runPs(): Promise<string> {
  return new Promise((resolvePromise) => {
    execFile(
      'ps',
      ['-eo', 'pid=,ppid=,rss='],
      { timeout: QUERY_TIMEOUT_MS },
      (error, stdout) => resolvePromise(error ? '' : stdout),
    );
  });
}

/** 解析进程表：Windows 用 CIM 的 JSON 行；POSIX 用 ps 的三列 */
function parseWindows(output: string): ProcRow[] {
  if (!output.trim()) return [];
  try {
    const parsed = JSON.parse(output) as
      | { ProcessId?: number; ParentProcessId?: number; WorkingSetSize?: number }
      | Array<{ ProcessId?: number; ParentProcessId?: number; WorkingSetSize?: number }>;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter((row) => typeof row.ProcessId === 'number')
      .map((row) => ({
        pid: row.ProcessId as number,
        ppid: row.ParentProcessId ?? 0,
        memoryKb: Math.round((row.WorkingSetSize ?? 0) / 1024),
      }));
  } catch {
    return [];
  }
}

function parsePosix(output: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of output.split('\n')) {
    const [pid, ppid, rss] = line.trim().split(/\s+/);
    if (!pid || !ppid || !rss) continue;
    const row = { pid: Number(pid), ppid: Number(ppid), memoryKb: Number(rss) };
    if (Number.isFinite(row.pid) && Number.isFinite(row.ppid)) rows.push(row);
  }
  return rows;
}

/** 从进程表汇总 rootPid 的整棵子树 */
export function summarizeTree(rows: ProcRow[], rootPid: number): ResourceSample | null {
  const byPid = new Map<number, ProcRow>();
  const byParent = new Map<number, ProcRow[]>();
  for (const row of rows) {
    byPid.set(row.pid, row);
    const list = byParent.get(row.ppid) ?? [];
    list.push(row);
    byParent.set(row.ppid, list);
  }

  const stack = [rootPid];
  let processes = 0;
  let memoryKb = 0;
  const seen = new Set<number>();
  while (stack.length > 0) {
    const pid = stack.pop() as number;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = byPid.get(pid);
    if (!row) continue;
    processes += 1;
    memoryKb += row.memoryKb;
    for (const child of byParent.get(pid) ?? []) stack.push(child.pid);
  }

  if (processes === 0) return null;
  return { memoryMb: Math.round(memoryKb / 1024), processes };
}

/** 按根 PID 查询整棵进程树；查不到返回 null */
export class OSResourceMonitor implements ResourceMonitor {
  constructor(private readonly rootPid: number) {}

  async sample(): Promise<ResourceSample | null> {
    const isWindows = process.platform === 'win32';
    const output = isWindows
      ? await runPowerShell(
          'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress',
        )
      : await runPs();
    if (!output.trim()) return null;
    return summarizeTree(isWindows ? parseWindows(output) : parsePosix(output), this.rootPid);
  }
}
