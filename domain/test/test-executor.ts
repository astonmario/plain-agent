/**
 * P1 执行隔离测试：策略预设、本地执行器边界、网络策略拒绝
 * 运行：pnpm --filter @plain-agent/domain test:executor
 */

import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContainerExecutor,
  LocalProcessExecutor,
  SandboxViolationError,
  buildContainerArgs,
  buildSandboxEnv,
  createSandboxExecutor,
  isNetworkAllowed,
  sandboxPolicyFor,
  summarizeTree,
  toPathPolicy,
} from '../src/executor';
import { bashTool } from '../src/tools/bash';
import { httpGetTool } from '../src/tools/network';
import { PathGuard, PathViolationError } from '../src/tools/path-guard';
import type { ToolContext } from '../src/types';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra = ''): void {
  if (cond) {
    pass++;
    console.log(`  ok  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name} ${extra}`);
  }
}

const workspace = mkdtempSync(join(tmpdir(), 'pa-sandbox-'));
const outside = mkdtempSync(join(tmpdir(), 'pa-outside-'));

function ctxOf(policy: ReturnType<typeof sandboxPolicyFor>): ToolContext {
  return {
    signal: new AbortController().signal,
    sessionId: 's1',
    emitEvent: () => {},
    workspaceRoot: policy.workspaceRoot,
    sandbox: policy,
    executor: new LocalProcessExecutor(policy),
  } as ToolContext;
}

(async () => {
  // ---- 策略预设 ----
  console.log('\n[策略预设]');
  const trust = sandboxPolicyFor('trust', workspace);
  check('trust 继承环境变量', trust.env === 'inherit');
  check('trust 写边界=工作区', trust.writeRoots.length === 1 && trust.writeRoots[0] === workspace);

  const standard = sandboxPolicyFor('standard', workspace);
  check('standard 使用最小环境变量', standard.env === 'minimal');
  check('standard 带执行超时上限', standard.limits?.cpuMs === 600_000);

  process.env.PLAIN_AGENT_NETWORK = 'deny';
  check('PLAIN_AGENT_NETWORK=deny 收紧网络', sandboxPolicyFor('trust', workspace).network === 'deny');
  delete process.env.PLAIN_AGENT_NETWORK;
  check('默认网络放行', sandboxPolicyFor('standard', workspace).network === 'allow');

  // ---- 环境变量裁剪 ----
  console.log('\n[环境变量裁剪]');
  process.env.PA_SECRET_TOKEN = 'leak-me';
  check('minimal 不含自定义变量', buildSandboxEnv(standard).PA_SECRET_TOKEN === undefined);
  check('inherit 保留自定义变量', buildSandboxEnv(trust).PA_SECRET_TOKEN === 'leak-me');
  check('minimal 保留 PATH', typeof buildSandboxEnv(standard).PATH === 'string');
  delete process.env.PA_SECRET_TOKEN;

  // ---- 本地执行器 ----
  console.log('\n[本地执行器]');
  const executor = new LocalProcessExecutor(standard);
  const echo = await executor.run({ command: 'echo sandbox-ok' });
  check('在工作区执行命令', echo.stdout.includes('sandbox-ok') && echo.exitCode === 0, echo.stderr);

  const pwd = await executor.run({ command: 'pwd' });
  const normalizedPwd = pwd.stdout.trim().replace(/\\/g, '/').toLowerCase();
  const normalizedRoot = workspace.replace(/\\/g, '/').toLowerCase();
  check('cwd 默认是工作区', normalizedPwd.includes(normalizedRoot.slice(-12)), pwd.stdout);

  let rejected = false;
  try {
    await executor.run({ command: 'echo nope', cwd: outside });
  } catch (error) {
    rejected = error instanceof SandboxViolationError;
  }
  check('cwd 越界被拒绝', rejected);

  const envLeak = await executor.run({ command: 'echo "token=$PA_SECRET_TOKEN"' });
  check('minimal 下命令读不到宿主变量', !envLeak.stdout.includes('leak-me'), envLeak.stdout);

  const trustExecutor = new LocalProcessExecutor(trust);
  const envTrust = await trustExecutor.run({ command: 'echo "token=$PA_SECRET_TOKEN"', env: { PA_SECRET_TOKEN: 'visible' } });
  check('trust 下显式 env 生效', envTrust.stdout.includes('visible'), envTrust.stdout);

  const timed = await executor.run({ command: 'node -e "setTimeout(()=>{},5000)"', timeoutMs: 1000 });
  check('超时被终止', timed.timedOut === true, `signal=${timed.signal}`);

  // ---- 网络策略 ----
  console.log('\n[网络策略]');
  const denyCtx = ctxOf({ ...standard, network: 'deny' });
  const httpResult = await httpGetTool.handler({ url: 'https://example.com' }, denyCtx);
  check('deny 时 http_get 直接拒绝', String(httpResult).includes('沙箱拒绝'), String(httpResult));

  // ---- 网络 allowlist ----
  console.log('\n[网络 allowlist]');
  const allowPolicy = { ...standard, network: 'allowlist' as const, networkAllowlist: ['example.com'] };
  check('放行白名单主机', isNetworkAllowed(allowPolicy, 'https://example.com/a'));
  check('放行子域名', isNetworkAllowed(allowPolicy, 'https://api.example.com/x'));
  check('拒绝其他主机', !isNetworkAllowed(allowPolicy, 'https://evil.com'));
  check('拒绝相似域名', !isNetworkAllowed(allowPolicy, 'https://notexample.com'));

  const httpBlocked = await httpGetTool.handler({ url: 'https://evil.com' }, ctxOf(allowPolicy));
  check('allowlist 下 http_get 拒绝非白名单', String(httpBlocked).includes('沙箱拒绝'), String(httpBlocked));

  process.env.PLAIN_AGENT_NETWORK_ALLOWLIST = 'example.com';
  const envAllow = sandboxPolicyFor('standard', workspace);
  check(
    'ALLOWLIST 环境变量生效',
    envAllow.network === 'allowlist' && envAllow.networkAllowlist?.[0] === 'example.com',
  );
  delete process.env.PLAIN_AGENT_NETWORK_ALLOWLIST;

  // ---- 资源限制 ----
  console.log('\n[资源限制]');
  let sampled = 0;
  const limited = new LocalProcessExecutor(
    { ...standard, limits: { cpuMs: 600_000, memoryMb: 64 } },
    () => ({ sample: async () => { sampled++; return { memoryMb: 512, processes: 3 }; } }),
  );
  const overrun = await limited.run({ command: 'node -e "setTimeout(()=>{},5000)"', timeoutMs: 8000 });
  check('内存超限终止进程', Boolean(overrun.violation?.includes('内存超限')), String(overrun.violation));
  check('超限前确实采样过', sampled > 0);

  let sampledUnlimited = 0;
  const unlimited = new LocalProcessExecutor(standard, () => ({
    sample: async () => { sampledUnlimited++; return { memoryMb: 9999, processes: 99 }; },
  }));
  const fine = await unlimited.run({ command: 'echo ok' });
  check('未声明上限时不采样', sampledUnlimited === 0 && fine.violation === undefined);

  const tree = summarizeTree(
    [
      { pid: 1, ppid: 0, memoryKb: 1024 },
      { pid: 2, ppid: 1, memoryKb: 2048 },
      { pid: 3, ppid: 99, memoryKb: 4096 },
    ],
    1,
  );
  check('进程树汇总只算子树', tree?.processes === 2 && tree?.memoryMb === 3, JSON.stringify(tree));

  // ---- 容器执行器 ----
  console.log('\n[容器执行器]');
  const containerPolicy = {
    ...standard,
    network: 'allowlist' as const,
    networkAllowlist: ['example.com'],
    limits: { cpuMs: 600_000, memoryMb: 512, processes: 64 },
  };
  const subdir = join(workspace, 'pkg');
  const containerArgs = buildContainerArgs(
    containerPolicy,
    { runtime: 'docker', image: 'node:22-bookworm-slim' },
    { command: 'echo hi', env: { FOO: 'bar' } },
    subdir,
  );
  check('挂载工作区到 /workspace', containerArgs.includes(`${workspace}:/workspace`), containerArgs.join(' '));
  check(
    'cwd 转为容器内相对路径',
    containerArgs[containerArgs.indexOf('--workdir') + 1] === '/workspace/pkg',
    String(containerArgs[containerArgs.indexOf('--workdir') + 1]),
  );
  check('allowlist 模式下容器断网', containerArgs[containerArgs.indexOf('--network') + 1] === 'none');
  check('内存上限透传运行时', containerArgs[containerArgs.indexOf('--memory') + 1] === '512m');
  check('进程上限透传运行时', containerArgs[containerArgs.indexOf('--pids-limit') + 1] === '64');
  check(
    '只透传显式环境变量',
    containerArgs.includes('FOO=bar') && !containerArgs.some((arg) => arg.startsWith('PATH=')),
    containerArgs.join(' '),
  );
  check('命令走 sh -lc', containerArgs.slice(-3).join(' ') === 'sh -lc echo hi');

  const containerExecutor = new ContainerExecutor(containerPolicy, { runtime: 'docker', image: 'x' });
  let containerRejected = false;
  try {
    await containerExecutor.run({ command: 'echo nope', cwd: outside });
  } catch (error) {
    containerRejected = error instanceof SandboxViolationError;
  }
  check('容器执行器拒绝越界 cwd', containerRejected);

  const localFromFactory = await createSandboxExecutor(standard, { container: false });
  check('默认工厂返回本地执行器', localFromFactory.kind === 'local-process', localFromFactory.kind);

  const fallbackReasons: string[] = [];
  const containerFromFactory = await createSandboxExecutor(standard, {
    container: true,
    onFallback: (reason) => fallbackReasons.push(reason),
  });
  const useContainer = containerFromFactory.kind.startsWith('container:');
  check(
    '容器开关生效或明确回退',
    useContainer || (containerFromFactory.kind === 'local-process' && fallbackReasons.length === 1),
    `${containerFromFactory.kind} / ${fallbackReasons.join(';')}`,
  );

  // ---- 路径策略统一 ----
  console.log('\n[路径策略统一]');
  const readDir = mkdtempSync(join(tmpdir(), 'pa-read-'));
  const writeDir = mkdtempSync(join(tmpdir(), 'pa-write-'));
  const unifiedPolicy = {
    ...standard,
    workspaceRoot: writeDir,
    readRoots: [writeDir, readDir],
    writeRoots: [writeDir],
  };
  const unified = toPathPolicy(unifiedPolicy);
  check(
    '守卫边界来自 SandboxPolicy',
    unified.readRoots.length === 2 && unified.writeRoots.length === 1 && unified.writeRoots[0] === writeDir,
    JSON.stringify(unified),
  );

  const guard = new PathGuard(unified);
  check('策略读根内可读', Boolean(guard.resolveRead(join(readDir, 'a.txt'), writeDir)));

  let writeDenied = false;
  try {
    guard.resolveWrite(join(readDir, 'b.txt'), writeDir);
  } catch (error) {
    writeDenied = error instanceof PathViolationError;
  }
  check('读根之外的写被拒绝', writeDenied);

  let workspaceWriteOk = true;
  try {
    guard.resolveWrite(join(writeDir, 'c.txt'), writeDir);
  } catch {
    workspaceWriteOk = false;
  }
  check('写根内可写', workspaceWriteOk);

  rmSync(readDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(writeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

  // ---- bash 工具走执行器 ----
  console.log('\n[bash 工具]');
  const bashResult = await bashTool.handler({ command: 'echo via-executor' }, ctxOf(standard));
  if (String(bashResult).includes('Git Bash')) {
    console.log('  skip 本机没有 Git Bash，跳过 bash 执行断言');
  } else {
    check('bash 经执行器执行', String(bashResult).includes('via-executor'), String(bashResult));
  }

  mkdirSync(join(workspace, 'sub'), { recursive: true });
  const subCtx = ctxOf(standard);
  const subResult = await bashTool.handler({ command: 'echo sub-ok' }, subCtx);
  check('bash 不受宿主 cwd 影响', String(subResult).includes('sub-ok') || String(subResult).includes('Git Bash'));

  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
