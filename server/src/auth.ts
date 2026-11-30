/**
 * 远程访问的鉴权（局域网直连模式）
 *
 * 设计取舍：
 * - 只有绑非 loopback 地址时才要求 token；绑 127.0.0.1 时等同本机，不打扰本地开发。
 * - SSE 用 EventSource 时无法自定义 header，所以同时接受 `?token=`。
 *   token 因此可能出现在访问日志里 —— 局域网自用可接受，公网部署必须走 TLS 并关日志。
 * - 比较用 sha256 摘要 + timingSafeEqual：先对齐长度，避免长度差异泄漏信息。
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context, Next } from 'hono';

export const TOKEN_HEADER = 'x-remote-token';

/** 不需要 token 的路径：页面本体与健康检查 */
function isPublicPath(path: string): boolean {
  return path === '/' || path === '/health' || path === '/index.html';
}

export function readToken(c: Context): string | null {
  const header = c.req.header(TOKEN_HEADER);
  if (header) return header.trim();

  const authorization = c.req.header('authorization');
  if (authorization?.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim();
  }

  const query = c.req.query('token');
  return query ? query.trim() : null;
}

export function tokenMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * token 中间件。传入空字符串表示不启用（仅当绑定 loopback 时允许）。
 */
export function createTokenGuard(token: string) {
  return async (c: Context, next: Next) => {
    if (isPublicPath(c.req.path)) return next();
    if (!tokenMatches(readToken(c), token)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    return next();
  };
}
