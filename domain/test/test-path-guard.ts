/**
 * PathGuard 单元测试
 * 运行：pnpm --filter @plain-agent/domain exec tsx test/test-path-guard.ts
 */

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PathGuard, PathViolationError } from '../src/tools/path-guard';
import { resolvePath } from '../src/tools/paths';
import { readFileTool } from '../src/tools/file';

const root = mkdtempSync(join(tmpdir(), 'pa-pathguard-'));
const workspace = join(root, 'workspace');
const outside = join(root, 'outside');
mkdirSync(workspace);
mkdirSync(outside);
writeFileSync(join(workspace, 'inside.txt'), 'hello inside', 'utf-8');
writeFileSync(join(outside, 'secret.txt'), 'top secret', 'utf-8');

const workspaceReal = realpathSync.native(workspace);
const guard = new PathGuard({ readRoots: [workspace], writeRoots: [workspace] });

// 1. 工作区内：相对路径、绝对路径、不存在的嵌套写路径
assert.equal(guard.resolveWrite('inside.txt', workspace), join(workspaceReal, 'inside.txt'));
assert.equal(guard.resolveWrite(join(workspace, 'inside.txt'), workspace), join(workspaceReal, 'inside.txt'));
assert.equal(
  guard.resolveWrite('sub/dir/new.txt', workspace),
  join(workspaceReal, 'sub', 'dir', 'new.txt'),
);
assert.equal(guard.resolveRead('inside.txt', workspace), join(workspaceReal, 'inside.txt'));

// 2. 越界：..、绝对路径、空字节
assert.throws(() => guard.resolveWrite('../outside/x.txt', workspace), PathViolationError);
assert.throws(() => guard.resolveWrite(join(outside, 'x.txt'), workspace), PathViolationError);
assert.throws(() => guard.resolveRead(join(outside, 'secret.txt'), workspace), PathViolationError);
assert.throws(() => guard.resolveWrite('inside.txt\0', workspace), PathViolationError);

// 3. 符号链接逃逸（Windows 用 junction，避免需要符号链接权限）
let linkCreated = false;
try {
  symlinkSync(outside, join(workspace, 'link'), 'junction');
  linkCreated = true;
} catch (error) {
  console.warn('[skip] 无法创建 junction:', (error as Error).message);
}
if (linkCreated) {
  assert.throws(() => guard.resolveRead('link/secret.txt', workspace), PathViolationError);
  assert.throws(() => guard.resolveWrite('link/evil.txt', workspace), PathViolationError);
}

// 4. 不传 guard 时保持旧行为
assert.equal(resolvePath('inside.txt', { base: workspace }), join(workspace, 'inside.txt'));

// 5. 文件工具集成：工作区内可读，区外被拒绝并返回 Error
const ctx: any = {
  signal: new AbortController().signal,
  sessionId: 'test-session',
  workspaceRoot: workspace,
  pathGuard: guard,
  emitEvent: () => {},
};
const ok = await readFileTool.handler({ filePath: 'inside.txt' }, ctx);
assert.match(ok, /hello inside/);

const denied = await readFileTool.handler({ filePath: join(outside, 'secret.txt') }, ctx);
assert.match(denied, /^Error:/);
assert.match(denied, /拒绝读取/);

rmSync(root, { recursive: true, force: true });
console.log('PASS test-path-guard');
