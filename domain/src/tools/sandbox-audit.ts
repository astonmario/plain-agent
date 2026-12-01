/**
 * 沙盒审计事件（P1）
 *
 * 工具被策略拒绝时统一从这里发事件：
 * - 返回给模型的仍是错误文案（模型可自纠，行为与改造前一致）；
 * - 事件只用于审计与可观测，不参与任务状态机；
 * - 审计失败不能改变拒绝结果，因此这里吞掉发送异常只打日志。
 */

import type { ToolContext } from '../types';
import { PathViolationError } from './path-guard';
import { resolvePath } from './paths';
import type { ResolvePathOptions } from './paths';

export type SandboxCapability = 'read' | 'write' | 'exec' | 'network';

export interface SandboxDenial {
  capability: SandboxCapability;
  /** 触发拒绝的工具名，便于审计定位 */
  tool: string;
  /** 被拒绝的目标：路径 / 命令 / URL */
  target: string;
  /** 可读的拒绝原因 */
  reason: string;
}

/** 发出沙盒拒绝事件；ctx 缺失或监听器抛错都不影响调用方 */
export function emitSandboxDenial(
  ctx: Pick<ToolContext, 'emitEvent'> | undefined,
  denial: SandboxDenial,
): void {
  try {
    ctx?.emitEvent?.({ type: 'sandbox-denied', ...denial, timestamp: Date.now() });
  } catch (error) {
    console.warn('[sandbox] 审计事件发送失败:', (error as Error).message);
  }
}

/**
 * 带审计的路径解析：越界时先发 sandbox-denied，再把原错误抛给工具
 * （工具层统一转成 `Error: ...` 文案，保持返回结构不变）。
 */
export function resolveAuditedPath(
  ctx: ToolContext,
  tool: string,
  filePath: string,
  options: ResolvePathOptions,
): string {
  try {
    return resolvePath(filePath, options);
  } catch (error) {
    if (error instanceof PathViolationError) {
      emitSandboxDenial(ctx, {
        capability: options.mode === 'write' ? 'write' : 'read',
        tool,
        target: String(filePath),
        reason: error.message,
      });
    }
    throw error;
  }
}
