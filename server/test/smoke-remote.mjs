/**
 * 远程访问层冒烟测试
 *
 * 只验证"传输/鉴权/实例化"这一层，**不触发任何 LLM 调用**：
 *   - 静态页在文件缺失时给出 503 而不是崩
 *   - 未带 token 的 API 请求一律 401
 *   - 带 token 的会话列表 / 创建 / attach 正常
 *   - attach 之后 /stream 不再 404，且返回 SSE 头
 *
 * 用 USERPROFILE 把会话库重定向到临时目录，避免污染真实 ~/.plain-agent。
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 3000 + Math.floor(Math.random() * 900);
const TOKEN = 'smoke-token-' + Math.random().toString(36).slice(2, 10);
const BASE = `http://127.0.0.1:${PORT}`;
const home = mkdtempSync(join(tmpdir(), 'pa-remote-home-'));

let passed = 0;
const failures = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message}`);
    console.log(`  ❌ ${name} — ${message}`);
  }
}

async function waitForReady(timeoutMs = 25_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('服务器在超时内没有就绪');
}

async function main() {
  console.log('\n远程访问层冒烟测试\n');

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/index.ts', `--port=${PORT}`, '--host=127.0.0.1'],
    {
      cwd: join(import.meta.dirname, '..'),
      env: {
        ...process.env,
        REMOTE_TOKEN: TOKEN,
        API_KEY: 'smoke-test-key',
        MODEL: 'smoke-model',
        BASE_URL: 'http://127.0.0.1:1',
        USERPROFILE: home,
        HOME: home,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  const logs = [];
  child.stdout.on('data', (chunk) => logs.push(String(chunk)));
  child.stderr.on('data', (chunk) => logs.push(String(chunk)));

  try {
    await waitForReady();

    await check('健康检查公开可访问', async () => {
      const res = await fetch(`${BASE}/health`);
      assert(res.status === 200, `status ${res.status}`);
      const body = await res.json();
      assert(body.status === 'ok', `status 字段: ${JSON.stringify(body)}`);
    });

    await check('手机端页面缺失时返回 503 而不是崩', async () => {
      const res = await fetch(`${BASE}/`);
      assert(res.status === 503, `status ${res.status}`);
      const text = await res.text();
      assert(text.includes('尚未就绪'), `body: ${text.slice(0, 60)}`);
    });

    await check('未带 token 的 API 请求被拒 401', async () => {
      const res = await fetch(`${BASE}/api/sessions`);
      assert(res.status === 401, `status ${res.status}`);
    });

    await check('错误 token 被拒', async () => {
      const res = await fetch(`${BASE}/api/sessions`, {
        headers: { 'x-remote-token': 'wrong' },
      });
      assert(res.status === 401, `status ${res.status}`);
    });

    await check('header 携带 token 可通过', async () => {
      const res = await fetch(`${BASE}/api/sessions`, {
        headers: { 'x-remote-token': TOKEN },
      });
      assert(res.status === 200, `status ${res.status}`);
      const body = await res.json();
      assert(Array.isArray(body.sessions), 'sessions 应为数组');
    });

    let sessionId = null;
    await check('创建会话', async () => {
      const res = await fetch(`${BASE}/api/sessions`, {
        method: 'POST',
        headers: { 'x-remote-token': TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'smoke' }),
      });
      assert(res.status === 201, `status ${res.status}`);
      const body = await res.json();
      assert(typeof body.sessionId === 'string' && body.sessionId.length > 0, 'sessionId');
      sessionId = body.sessionId;
    });

    await check('attach 让会话实例化并返回水位', async () => {
      const res = await fetch(`${BASE}/api/sessions/${sessionId}/attach`, {
        method: 'POST',
        headers: { 'x-remote-token': TOKEN },
      });
      assert(res.status === 200, `status ${res.status}`);
      const body = await res.json();
      assert(body.seq === 0, `seq 应为 0，实际 ${body.seq}`);
      assert(body.running === false, 'running 应为 false');
    });

    await check('attach 之后 /stream 不再 404，返回 SSE', async () => {
      const controller = new AbortController();
      const res = await fetch(
        `${BASE}/api/sessions/${sessionId}/stream?since=0&token=${TOKEN}`,
        { signal: controller.signal },
      );
      assert(res.status === 200, `status ${res.status}`);
      const contentType = res.headers.get('content-type') ?? '';
      assert(contentType.includes('text/event-stream'), `content-type: ${contentType}`);
      controller.abort();
    });

    await check('未实例化的会话 /stream 仍返回 404（说明 attach 是必要的）', async () => {
      const res = await fetch(
        `${BASE}/api/sessions/00000000-0000-0000-0000-000000000000/stream?since=0`,
        { headers: { 'x-remote-token': TOKEN } },
      );
      assert(res.status === 404, `status ${res.status}`);
    });

    await check('启动日志不包含 token 明文', () => {
      const text = logs.join('');
      assert(!text.includes(TOKEN), '日志里出现了 token');
    });
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 400));
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  console.log(`\n通过 ${passed}，失败 ${failures.length}\n`);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`  - ${failure}`);
    console.error('\n--- 服务器日志 ---');
    console.error(logs.join('').slice(-2000));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('测试异常:', error);
  process.exitCode = 1;
});
