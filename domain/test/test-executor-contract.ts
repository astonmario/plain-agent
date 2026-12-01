/**
 * P1 执行隔离契约测试
 *
 * 锁住「permissionMode → SandboxPolicy → 路径/命令/网络边界 → 工具接线」这条链上
 * 跨模块必须成立的不变量。与两个既有测试互补：
 *  - test-executor.ts：执行器实现细节（阈值、容器参数、采样）
 *  - test-path-guard.ts：守卫单测（归一化、junction）
 * 本文件只断言「适配器与工具可以依赖的契约」，实现内部怎么变都不该影响这些断言。
 *
 * 运行：pnpm --filter @plain-agent/domain test:executor-contract
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ContainerExecutor,
  LocalProcessExecutor,
  SandboxViolationError,
  createSandboxExecutor,
  isNetworkAllowed,
  networkDenialMessage,
  resolveSandboxCwd,
  sandboxPolicyFor,
  toPathPolicy,
  withinRoots,
} from '../src/executor';
import type { ExecRequest, ExecResult, Executor, SandboxPolicy } from '../src/executor';
import { bashTool } from '../src/tools/bash';
import { readFileTool, writeFileTool } from '../src/tools/file';
import { httpGetTool } from '../src/tools/network';
import { webFetchTool } from '../src/tools/web';
import { PathGuard, PathViolationError } from '../src/tools/path-guard';
import type { AgentEvent, ToolContext } from '../src/types';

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

/** 断言某次调用抛出的错误类型 */
function throwsType(fn: () => unknown, type: new (...args: never[]) => Error): Error | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof type ? error : null;
  }
}

const root = mkdtempSync(join(tmpdir(), 'pa-contract-'));
const workspace = join(root, 'workspace');
const sibling = join(root, 'workspace-evil');
const outside = join(root, 'outside');
for (const dir of [workspace, sibling, outside]) mkdirSync(dir, { recursive: true });

// 契约测试必须在确定的环境下跑：清掉可能影响策略的环境变量
for (const key of [
  'PLAIN_AGENT_NETWORK',
  'PLAIN_AGENT_NETWORK_ALLOWLIST',
  'PLAIN_AGENT_MAX_MEMORY_MB',
  'PLAIN_AGENT_MAX_PROCESSES',
]) {
  delete process.env[key];
}

const standard = sandboxPolicyFor('standard', workspace);
const trust = sandboxPolicyFor('trust', workspace);

function ctxOf(
  policy: SandboxPolicy,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  return {
    signal: new AbortController().signal,
    sessionId: 'contract-session',
    emitEvent: () => {},
    workspaceRoot: policy.workspaceRoot,
    sandbox: policy,
    executor: new LocalProcessExecutor(policy),
    ...overrides,
  } as ToolContext;
}

function okResult(stdout: string, extra: Partial<ExecResult> = {}): ExecResult {
  return {
    stdout,
    stderr: '',
    exitCode: 0,
    signal: null,
    timedOut: false,
    durationMs: 1,
    ...extra,
  };
}

(async () => {
  // ---- 接口面：执行器可替换，调用方只认 Executor ----
  console.log('\n[执行器接口]');
  const local = new LocalProcessExecutor(standard);
  check(
    '本地执行器满足 Executor 契约',
    local.kind === 'local-process' && local.policy === standard && typeof local.run === 'function',
  );
  check('容器执行器 kind 标识运行时', new ContainerExecutor(standard, { runtime: 'docker', image: 'x' }).kind === 'container:docker');
  const fromFactory = await createSandboxExecutor(standard, { container: false });
  check('工厂原样透传策略', fromFactory.policy === standard && fromFactory.kind === 'local-process');

  // ---- 策略不变量：任何模式都不能出现「写得到、读不到」「工作区不可写」 ----
  console.log('\n[策略不变量]');
  const modes = ['standard', 'trust', 'ask'] as const;
  const policies = modes.map((mode) => sandboxPolicyFor(mode, workspace));
  check(
    '工作区始终在写边界内',
    policies.every((policy) => withinRoots(policy.workspaceRoot, policy.writeRoots)),
    JSON.stringify(policies.map((p) => p.writeRoots)),
  );
  check(
    '写边界不超出读边界',
    policies.every((policy) => policy.writeRoots.every((dir) => withinRoots(dir, policy.readRoots))),
    JSON.stringify(policies.map((p) => [p.readRoots, p.writeRoots])),
  );
  check('trust 继承宿主环境且不设资源上限', trust.env === 'inherit' && trust.limits === undefined);
  check(
    'standard/ask 使用最小环境并带默认超时',
    policies.filter((p) => p.env === 'minimal').length === 2 &&
      policies.every((p) => p.env === 'inherit' || (p.limits?.cpuMs ?? 0) > 0),
  );
  const askPolicy = sandboxPolicyFor('ask', workspace);
  check('ask 与 standard 同构', JSON.stringify(askPolicy) === JSON.stringify(standard));

  const pathPolicy = toPathPolicy(standard);
  check(
    '路径边界与命令边界同源',
    pathPolicy.writeRoots.length === standard.writeRoots.length &&
      pathPolicy.writeRoots.every((dir, i) => dir === standard.writeRoots[i]) &&
      pathPolicy.readRoots.every((dir, i) => dir === standard.readRoots[i]),
  );

  process.env.PLAIN_AGENT_MAX_MEMORY_MB = '256';
  check('内存上限可由环境变量收紧', sandboxPolicyFor('standard', workspace).limits?.memoryMb === 256);
  delete process.env.PLAIN_AGENT_MAX_MEMORY_MB;

  // ---- 路径边界：所有逃逸方式在守卫层被统一拒绝 ----
  console.log('\n[路径边界]');
  // 策略派生的守卫（读根含 home，写根仅工作区）：写侧越界由它兜底
  const guard = new PathGuard(toPathPolicy(standard));
  // 逃逸用例把读根也收窄到工作区，避免 home 内的临时目录被合法放行
  const strictGuard = new PathGuard({ readRoots: [workspace], writeRoots: [workspace] });
  check(
    '默认读边界包含工作区与 home',
    standard.readRoots.includes(resolve(workspace)) && standard.readRoots.includes(homedir()),
    JSON.stringify(standard.readRoots),
  );

  check('../ 逃逸被拒绝', throwsType(() => strictGuard.resolveWrite('../outside/x.txt', workspace), PathViolationError) !== null);
  check(
    '绝对路径越界被拒绝',
    throwsType(() => strictGuard.resolveRead(join(outside, 'secret.txt'), workspace), PathViolationError) !== null,
  );
  check(
    '前缀相似目录不算工作区',
    throwsType(() => strictGuard.resolveWrite(join(sibling, 'x.txt'), workspace), PathViolationError) !== null,
  );

  const fsError = throwsType(() => guard.resolveWrite(join(outside, 'x.txt'), workspace), PathViolationError);
  check(
    '拒绝文案含动作与允许范围',
    Boolean(fsError && fsError.message.includes('写入') && fsError.message.includes(standard.workspaceRoot)),
    fsError?.message ?? 'no error',
  );

  // 读根内可读、写根外不可写：读/写边界必须由同一份策略派生
  const multiRead = { ...standard, readRoots: [workspace, outside], writeRoots: [workspace] };
  const multiGuard = new PathGuard(toPathPolicy(multiRead));
  check(
    '读根内可读、写根外不可写',
    Boolean(multiGuard.resolveRead(join(outside, 'secret.txt'), workspace)) &&
      throwsType(() => multiGuard.resolveWrite(join(outside, 'x.txt'), workspace), PathViolationError) !== null,
  );

  let junctionCreated = false;
  try {
    symlinkSync(outside, join(workspace, 'link'), 'junction');
    junctionCreated = true;
  } catch (error) {
    console.warn('  [skip] 无法创建 junction:', (error as Error).message);
  }
  if (junctionCreated) {
    check(
      '符号链接逃逸被拒绝',
      throwsType(() => strictGuard.resolveRead('link/secret.txt', workspace), PathViolationError) !== null &&
        throwsType(() => strictGuard.resolveWrite('link/evil.txt', workspace), PathViolationError) !== null,
    );
  } else {
    console.log('  skip 符号链接逃逸（环境不支持 junction）');
  }

  // ---- 命令边界：cwd 必须落在写边界内，超时/中断/资源超限都有可读结果 ----
  console.log('\n[命令边界]');
  check('默认 cwd 是工作区', local.resolveCwd() === resolve(workspace), local.resolveCwd());
  const siblingCwd = throwsType(() => local.resolveCwd(sibling), SandboxViolationError);
  check(
    '前缀相似目录不能作为 cwd',
    siblingCwd !== null && siblingCwd.message.includes('越界'),
    siblingCwd?.message ?? 'no error',
  );

  const marker = await local.run({ command: 'echo contract > mark.txt' });
  const markerPath = join(workspace, 'mark.txt');
  check(
    '命令落盘位置在工作区',
    marker.exitCode === 0 && existsSync(markerPath) && readFileSync(markerPath, 'utf-8').includes('contract'),
    `${marker.exitCode} / ${marker.stderr}`,
  );

  const timed = await local.run({ command: 'node -e "setTimeout(()=>{},5000)"', timeoutMs: 1000 });
  check('超时终止并标记 timedOut', timed.timedOut === true, `signal=${timed.signal}`);

  const controller = new AbortController();
  const startedAt = Date.now();
  const aborting = local.run({
    command: 'node -e "setTimeout(()=>{},5000)"',
    timeoutMs: 20_000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 200);
  const aborted = await aborting;
  check(
    'abort 中断执行',
    Date.now() - startedAt < 4000 && (aborted.signal !== null || /abort/i.test(aborted.stderr)),
    `signal=${aborted.signal} dur=${aborted.durationMs} stderr=${aborted.stderr.slice(0, 60)}`,
  );

  const limited = new LocalProcessExecutor(
    { ...standard, limits: { cpuMs: 600_000, memoryMb: 64 } },
    () => ({ sample: async () => ({ memoryMb: 512, processes: 3 }) }),
  );
  const overrun = await limited.run({ command: 'node -e "setTimeout(()=>{},5000)"', timeoutMs: 8000 });
  check('资源超限返回可读 violation', Boolean(overrun.violation?.includes('内存超限')), String(overrun.violation));
  check('资源超限后进程被终止', overrun.exitCode !== 0 || overrun.signal !== null, `exit=${overrun.exitCode} signal=${overrun.signal}`);

  // ---- 网络边界：三态语义固定，未配置策略时保持旧行为 ----
  console.log('\n[网络边界]');
  const deny = { ...standard, network: 'deny' as const };
  const allowlist = { ...standard, network: 'allowlist' as const, networkAllowlist: ['example.com'] };
  check('deny 拒绝一切', !isNetworkAllowed(deny, 'https://example.com') && !isNetworkAllowed(deny, 'http://127.0.0.1:8080/'));
  check(
    'allowlist 放行域名与子域',
    isNetworkAllowed(allowlist, 'https://example.com/a') && isNetworkAllowed(allowlist, 'https://api.example.com/x'),
  );
  check(
    'allowlist 拒绝相似域名与非白名单',
    !isNetworkAllowed(allowlist, 'https://notexample.com') && !isNetworkAllowed(allowlist, 'https://evil.com'),
  );
  check('allow 放行', isNetworkAllowed({ ...standard, network: 'allow' }, 'https://evil.com'));
  check('无策略时放行（向后兼容）', isNetworkAllowed(undefined, 'https://evil.com') && networkDenialMessage(undefined, 'https://evil.com') === null);
  const denial = networkDenialMessage(allowlist, 'https://evil.com');
  check(
    '拒绝文案含模式与目标',
    Boolean(denial && denial.includes('沙箱拒绝') && denial.includes('allowlist') && denial.includes('evil.com')),
    denial ?? 'null',
  );

  // ---- 工具接线：工具只认 ctx.executor / ctx.pathGuard / ctx.sandbox ----
  console.log('\n[工具接线]');
  const seen: ExecRequest[] = [];
  const stubExecutor: Executor = {
    kind: 'stub',
    policy: standard,
    run: async (request) => {
      seen.push(request);
      return okResult('stub-out');
    },
  };
  const stubBash = await bashTool.handler({ command: 'echo hi' }, ctxOf(standard, { executor: stubExecutor }));
  check(
    'bash 前台命令经执行器',
    String(stubBash).includes('stub-out') && seen.length === 1 && seen[0].command === 'echo hi',
    String(stubBash),
  );

  const violationBash = await bashTool.handler(
    { command: 'echo hi' },
    ctxOf(standard, {
      executor: { ...stubExecutor, run: async () => okResult('', { violation: '内存超限：512MB > 64MB' }) },
    }),
  );
  check('bash 把资源超限转成可读文案', String(violationBash).startsWith('[资源超限]'), String(violationBash));

  let launched: unknown[] = [];
  const fakeJobs = {
    launch: async (...args: unknown[]) => {
      launched = args;
      return 'job-contract';
    },
  };
  // jobs 是 bash 工具的内部依赖（非 ToolContext 契约字段），这里按实现注入
  const jobCtx = ctxOf(standard) as ToolContext & { jobs: unknown };
  jobCtx.jobs = fakeJobs;
  const jobBash = await bashTool.handler({ command: 'echo bg', run_in_background: true }, jobCtx);
  check(
    '后台任务 cwd 落在工作区',
    launched[2] === standard.workspaceRoot && String(jobBash).includes('job-contract'),
    `${String(launched[2])} / ${String(jobBash)}`,
  );

  const deniedHttp = await httpGetTool.handler({ url: 'https://evil.com' }, ctxOf(deny));
  check('http_get 在 deny 下直接拒绝', String(deniedHttp).includes('沙箱拒绝'), String(deniedHttp));

  const readWithoutGuard = await readFileTool.handler(
    { filePath: join(workspace, 'mark.txt') },
    { signal: new AbortController().signal, sessionId: 's', workspaceRoot: workspace, emitEvent: () => {} } as ToolContext,
  );
  check('文件工具无守卫时保留旧行为', String(readWithoutGuard).includes('contract'), String(readWithoutGuard).slice(0, 80));

  // ---- 错误可识别：上层按 name 判定，避免文案漂移影响编排 ----
  console.log('\n[错误类型]');
  const sandboxError = throwsType(() => resolveSandboxCwd(standard, sibling), SandboxViolationError);
  check('SandboxViolationError.name 稳定', sandboxError?.name === 'SandboxViolationError');
  const sandboxDetail = (sandboxError as SandboxViolationError | null)?.detail ?? '';
  check(
    'SandboxViolationError 带允许范围',
    sandboxDetail.includes(standard.workspaceRoot),
    sandboxDetail,
  );
  const pathError = throwsType(() => strictGuard.resolveRead(join(outside, 'x'), workspace), PathViolationError);
  check('PathViolationError 带请求路径', Boolean(pathError && (pathError as PathViolationError).requestedPath === join(outside, 'x')));

  // ---- 审计事件：每次拒绝都留痕，正常调用不产生噪音 ----
  console.log('\n[审计事件]');
  const audit: AgentEvent[] = [];
  const auditCtx = ctxOf(standard, { pathGuard: strictGuard, emitEvent: (event) => audit.push(event) });

  const readDenied = await readFileTool.handler({ filePath: join(outside, 'secret.txt') }, auditCtx);
  const readEvent = audit[0];
  check(
    '越界读留下 sandbox-denied(read)',
    String(readDenied).startsWith('Error:') &&
      audit.length === 1 &&
      readEvent?.type === 'sandbox-denied' &&
      readEvent.capability === 'read' &&
      readEvent.tool === 'read_file' &&
      readEvent.target === join(outside, 'secret.txt'),
    JSON.stringify(readEvent),
  );
  const readDenial = readEvent?.type === 'sandbox-denied' ? readEvent : null;
  check('审计原因可直接展示', Boolean(readDenial?.reason.includes('拒绝读取')), readDenial?.reason ?? '');

  audit.length = 0;
  await writeFileTool.handler({ filePath: join(outside, 'x.txt'), content: 'x' }, auditCtx);
  check(
    '越界写留下 sandbox-denied(write)',
    audit.length === 1 && audit[0].type === 'sandbox-denied' && audit[0].capability === 'write' && audit[0].tool === 'write_file',
    JSON.stringify(audit[0]),
  );

  audit.length = 0;
  await httpGetTool.handler({ url: 'https://evil.com' }, ctxOf(deny, { emitEvent: (event) => audit.push(event) }));
  check(
    '网络拒绝留下 sandbox-denied(network)',
    audit.length === 1 && audit[0].type === 'sandbox-denied' && audit[0].capability === 'network' && audit[0].tool === 'http_get',
    JSON.stringify(audit[0]),
  );

  audit.length = 0;
  await webFetchTool.handler({ url: 'https://evil.com' }, ctxOf(deny, { emitEvent: (event) => audit.push(event) }));
  check(
    'web_fetch 拒绝同样审计',
    audit.length === 1 && audit[0].type === 'sandbox-denied' && audit[0].tool === 'web_fetch',
    JSON.stringify(audit[0]),
  );

  audit.length = 0;
  const execDenied = await bashTool.handler(
    { command: 'echo hi' },
    ctxOf(standard, {
      emitEvent: (event) => audit.push(event),
      executor: {
        kind: 'stub',
        policy: standard,
        run: async () => {
          throw new SandboxViolationError('命令工作目录越界：C:\\Windows');
        },
      },
    }),
  );
  check(
    '命令越界留下 sandbox-denied(exec)',
    String(execDenied).startsWith('Error:') &&
      audit.length === 1 &&
      audit[0].type === 'sandbox-denied' &&
      audit[0].capability === 'exec' &&
      audit[0].tool === 'bash' &&
      audit[0].target === 'echo hi',
    JSON.stringify(audit[0]),
  );

  audit.length = 0;
  await readFileTool.handler({ filePath: join(workspace, 'mark.txt') }, auditCtx);
  check('正常调用不产生审计事件', audit.length === 0, JSON.stringify(audit));

  const originalWarn = console.warn;
  console.warn = () => {};
  const failingAudit = await readFileTool.handler(
    { filePath: join(outside, 'secret.txt') },
    ctxOf(standard, {
      pathGuard: strictGuard,
      emitEvent: () => {
        throw new Error('audit sink down');
      },
    }),
  );
  console.warn = originalWarn;
  check('审计失败不改变拒绝结果', String(failingAudit).includes('拒绝读取'), String(failingAudit).slice(0, 80));

  // 收尾：先摘掉 junction 再删目录；被杀进程可能短暂占用 cwd，失败不影响结论
  await new Promise((r) => setTimeout(r, 200));
  try {
    rmSync(join(workspace, 'link'), { recursive: false, force: true });
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn('  [warn] 清理临时目录失败:', (error as Error).message);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
