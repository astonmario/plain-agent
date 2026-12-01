/**
 * 本地进程执行器：开发默认实现
 *
 * 与改造前的差别只有三处，且都来自 SandboxPolicy：
 * 1. 命令 cwd 默认是工作区，且必须落在 writeRoots 内（越界直接拒绝）；
 * 2. standard/ask 下只注入最小环境变量；
 * 3. 超时统一走 killTree，信号终止与退出码归一化为 ExecResult。
 *
 * 它不是强隔离（进程仍以用户权限运行）；需要更强隔离时由
 * ContainerExecutor 替换（同一 Executor 接口）。
 */

import type {
  ExecRequest,
  ExecResult,
  Executor,
  ResourceMonitorFactory,
  SandboxPolicy,
} from './types';
import { buildSandboxEnv } from './policy';
import { resolveSandboxCwd } from './paths';
import { clampTimeout, defaultTimeoutFor, runProcess } from './spawn-run';
import { OSResourceMonitor } from './monitor';
import { resolveShell } from '../tools/shell';

export class LocalProcessExecutor implements Executor {
  readonly kind = 'local-process';

  constructor(
    readonly policy: SandboxPolicy,
    /** 资源采样器注入点：默认用操作系统查询，测试可替换成确定性替身 */
    private readonly monitorFactory: ResourceMonitorFactory = (pid) => new OSResourceMonitor(pid),
  ) {}

  /** 解析并校验 cwd；越界抛 SandboxViolationError */
  resolveCwd(requested?: string): string {
    return resolveSandboxCwd(this.policy, requested);
  }

  run(request: ExecRequest): Promise<ExecResult> {
    const cwd = this.resolveCwd(request.cwd);
    const { binary } = resolveShell(cwd, request.gitBashPath);

    return runProcess({
      binary,
      args: ['-c', request.command],
      cwd,
      env: buildSandboxEnv(this.policy, request.env),
      timeoutMs: clampTimeout(request.timeoutMs, defaultTimeoutFor(this.policy.limits)),
      signal: request.signal,
      limits: this.policy.limits,
      monitorFactory: this.monitorFactory,
    });
  }
}
