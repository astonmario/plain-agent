/**
 * 网络策略判定
 *
 * - deny：全部拒绝
 * - allowlist：仅白名单主机（条目 example.com 同时匹配 *.example.com）
 * - allow：放行
 */

import type { SandboxPolicy } from './types';

/** 从 URL 或裸主机名取出 host（小写，去掉端口） */
export function hostOf(target: string): string {
  const raw = target.trim().toLowerCase();
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname;
  } catch {
    return raw.split('/')[0].split(':')[0];
  }
}

export function isNetworkAllowed(policy: SandboxPolicy | undefined, target: string): boolean {
  if (!policy) return true;
  if (policy.network === 'allow') return true;
  if (policy.network === 'deny') return false;

  const host = hostOf(target);
  const allowlist = (policy.networkAllowlist ?? []).map((entry) => hostOf(entry));
  return allowlist.some((entry) =>
    host === entry || host.endsWith(`.${entry}`),
  );
}

/** 统一拒绝文案：便于工具直接返回给模型 */
export function networkDenialMessage(policy: SandboxPolicy | undefined, target: string): string | null {
  if (isNetworkAllowed(policy, target)) return null;
  const mode = policy?.network ?? 'allow';
  const detail = mode === 'deny'
    ? '网络策略为 deny'
    : `主机不在 allowlist（${(policy?.networkAllowlist ?? []).join(', ') || '空'}）`;
  return `[沙箱拒绝] ${detail}，未发起请求：${target}`;
}
