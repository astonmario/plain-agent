/**
 * 执行器抽象（P1 执行隔离）
 *
 * 目标：工具不再直接 `child_process` 裸跑，而是把「跑什么、在哪跑、允许什么」
 * 收口到 SandboxPolicy，由 Executor 负责落地。当前提供 LocalProcessExecutor，
 * Windows Job Object / 容器执行器后续按同一接口接入，调用方不用改。
 */

export interface SandboxLimits {
  /** 单次执行超时上限（毫秒）；缺省由执行器决定 */
  cpuMs?: number;
  /** 内存上限（MB）；本地执行器暂不强制，留给强隔离执行器 */
  memoryMb?: number;
  /** 并发进程上限；本地执行器暂不强制 */
  processes?: number;
}

export interface SandboxPolicy {
  /** 工作区根：命令默认 cwd，也是写边界 */
  workspaceRoot: string;
  /** 允许读取的根目录 */
  readRoots: string[];
  /** 允许写入的根目录（同时作为命令 cwd 的允许范围） */
  writeRoots: string[];
  /** 网络策略：deny = 全部拒绝；allowlist = 仅 networkAllowlist 内的主机 */
  network: 'deny' | 'allowlist' | 'allow';
  /** allowlist 模式下的主机白名单；条目 example.com 同时匹配其子域名 */
  networkAllowlist?: string[];
  /** 环境变量：minimal 只保留运行必需项 */
  env: 'minimal' | 'inherit';
  limits?: SandboxLimits;
}

export interface ExecRequest {
  command: string;
  /** 默认 policy.workspaceRoot；越界直接拒绝 */
  cwd?: string;
  /** 额外环境变量（仍受 env 策略约束） */
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  gitBashPath?: string;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  /** 资源限制被突破时的原因（进程已被终止） */
  violation?: string;
}

/** 一次资源采样：进程树的内存与进程数 */
export interface ResourceSample {
  memoryMb: number;
  processes: number;
}

export interface ResourceMonitor {
  /** 采样一次；无法采样时返回 null（不据此判定超限） */
  sample(): Promise<ResourceSample | null>;
}

/** 按根进程 PID 创建采样器 */
export type ResourceMonitorFactory = (rootPid: number) => ResourceMonitor;

export interface Executor {
  readonly kind: string;
  readonly policy: SandboxPolicy;
  run(request: ExecRequest): Promise<ExecResult>;
}

/** 策略拒绝执行（cwd 越界等）；与工具错误区分，便于测试断言 */
export class SandboxViolationError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'SandboxViolationError';
  }
}
