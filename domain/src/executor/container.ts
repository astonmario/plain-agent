/**
 * 容器执行器：把命令放进一次性容器里跑
 *
 * 隔离收益：文件系统只有挂载的工作区、网络可为 none、内存/进程上限由运行时强制。
 * 代价：依赖本机 Docker/Podman，镜像与工具链需预置（默认 node:22-bookworm-slim）。
 *
 * 路径约定：工作区挂到容器内 /workspace，命令 cwd 仍是工作区内的相对路径，
 * 避免 Windows 盘符路径在 Linux 容器里不合法。
 */

import { execFile } from 'node:child_process';
import { relative } from 'node:path';
import type { ExecRequest, ExecResult, Executor, SandboxPolicy } from './types';
import { buildSandboxEnv } from './policy';
import { resolveSandboxCwd } from './paths';
import { clampTimeout, defaultTimeoutFor, runProcess } from './spawn-run';

export type ContainerRuntime = 'docker' | 'podman';

export interface ContainerExecutorOptions {
  runtime: ContainerRuntime;
  image: string;
}

/** 容器内工作区挂载点 */
export const CONTAINER_WORKDIR = '/workspace';

/** 探测可用的容器运行时；都不可用时返回 null（调用方回退本地执行器） */
export async function detectContainerRuntime(): Promise<ContainerRuntime | null> {
  for (const runtime of ['docker', 'podman'] as const) {
    if (await runtimeAvailable(runtime)) return runtime;
  }
  return null;
}

function runtimeAvailable(runtime: ContainerRuntime): Promise<boolean> {
  return new Promise((resolvePromise) => {
    execFile(
      runtime,
      ['version', '--format', '{{.Server.Version}}'],
      { timeout: 4000, windowsHide: true },
      (error, stdout) => resolvePromise(!error && Boolean(stdout.trim())),
    );
  });
}

/** 构造 docker/podman 参数；导出以便测试（无需真实运行时） */
export function buildContainerArgs(
  policy: SandboxPolicy,
  options: ContainerExecutorOptions,
  request: ExecRequest,
  cwd: string,
): string[] {
  const rel = relative(policy.workspaceRoot, cwd).replace(/\\/g, '/');
  const workdir = rel ? `${CONTAINER_WORKDIR}/${rel}` : CONTAINER_WORKDIR;
  const network = policy.network === 'allow' ? 'bridge' : 'none';

  const args = [
    'run', '--rm', '-i',
    '--network', network,
    '--workdir', workdir,
    '-v', `${policy.workspaceRoot}:${CONTAINER_WORKDIR}`,
  ];
  if (policy.limits?.memoryMb) args.push('--memory', `${policy.limits.memoryMb}m`);
  if (policy.limits?.processes) args.push('--pids-limit', String(policy.limits.processes));

  // 只透传请求里显式的变量；容器镜像自带 PATH/HOME，不要用宿主覆盖
  for (const [key, value] of Object.entries(request.env ?? {})) {
    args.push('-e', `${key}=${value}`);
  }

  args.push(options.image, 'sh', '-lc', request.command);
  return args;
}

export class ContainerExecutor implements Executor {
  readonly kind: string;

  constructor(
    readonly policy: SandboxPolicy,
    private readonly options: ContainerExecutorOptions,
  ) {
    this.kind = `container:${options.runtime}`;
  }

  run(request: ExecRequest): Promise<ExecResult> {
    const cwd = resolveSandboxCwd(this.policy, request.cwd);

    return runProcess({
      binary: this.options.runtime,
      args: buildContainerArgs(this.policy, this.options, request, cwd),
      // 宿主机侧 cwd 用工作区根，容器内 cwd 由 --workdir 指定
      cwd: this.policy.workspaceRoot,
      env: buildSandboxEnv(this.policy),
      timeoutMs: clampTimeout(request.timeoutMs, defaultTimeoutFor(this.policy.limits)),
      signal: request.signal,
      // 内存/进程上限由容器运行时强制，不做进程树采样
    });
  }
}
