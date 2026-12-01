/**
 * 结构化日志（JSON Lines）
 *
 * 约定：一行一个 JSON，固定字段 `ts / level / msg`，业务字段用 snake_case
 * （trace_id / task_id / session_id），与事件里的 traceId / taskId 一一对应。
 *
 * 为什么不用 pino：server 只需要把一行 JSON 写到 stdout，多一个依赖不值得。
 * 本地调试想直接看人话时设 LOG_FORMAT=pretty。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogFields {
  trace_id?: string;
  task_id?: string;
  session_id?: string;
  [key: string]: unknown;
}

const PRETTY = process.env.LOG_FORMAT === 'pretty';

/** 写一行日志；warn/error 走 stderr，便于容器按流分级 */
export function log(level: LogLevel, msg: string, fields: LogFields = {}): void {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    clean[key] = value;
  }

  const sink = level === 'error' || level === 'warn' ? console.error : console.log;

  if (PRETTY) {
    const extra = Object.entries(clean)
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join(' ');
    sink(`[${level}] ${msg}${extra ? ` ${extra}` : ''}`);
    return;
  }

  sink(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...clean }));
}

/** 把未知错误收敛成可序列化的字段 */
export function errorFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { error: error.message, error_name: error.name };
  }
  return { error: String(error) };
}
