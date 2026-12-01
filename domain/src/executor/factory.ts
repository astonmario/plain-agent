/**
 * 执行器工厂：按开关与运行时可用性选择实现
 *
 * 默认本地执行器；`PLAIN_AGENT_SANDBOX=container` 时才尝试容器，
 * 运行时不可用则回退本地并通过 onFallback 告警（不静默降级）。
 */

import type { Executor, SandboxPolicy } from './types';
import { LocalProcessExecutor } from './local';
import { ContainerExecutor, detectContainerRuntime } from './container';

export interface CreateExecutorOptions {
  /** 是否尝试容器执行器 */
  container?: boolean;
  /** 容器镜像；默认 node:22-bookworm-slim，可用 PLAIN_AGENT_CONTAINER_IMAGE 覆盖 */
  image?: string;
  onFallback?: (reason: string) => void;
}

export const DEFAULT_CONTAINER_IMAGE = 'node:22-bookworm-slim';

export async function createSandboxExecutor(
  policy: SandboxPolicy,
  options: CreateExecutorOptions = {},
): Promise<Executor> {
  if (!options.container) return new LocalProcessExecutor(policy);

  const runtime = await detectContainerRuntime();
  if (!runtime) {
    options.onFallback?.('未检测到可用的 Docker/Podman，已回退本地执行器');
    return new LocalProcessExecutor(policy);
  }

  const image = options.image ?? process.env.PLAIN_AGENT_CONTAINER_IMAGE ?? DEFAULT_CONTAINER_IMAGE;
  return new ContainerExecutor(policy, { runtime, image });
}
