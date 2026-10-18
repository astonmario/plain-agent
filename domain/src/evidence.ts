/**
 * 错误证据抽取与保留
 *
 * 压缩可以改写叙事，但不能改写证据：
 * 异常类型、失败测试、关键数字、文件路径、行号、原始日志 handle 必须可追溯。
 */

import { createHash } from 'node:crypto';
import type { ChatMessage } from './types';

export type EvidenceKind =
  | 'exception'
  | 'failing_test'
  | 'tool_error'
  | 'warning'
  | 'metric'
  | 'file_ref';

export interface EvidenceFrame {
  file: string;
  line: number;
  column?: number;
  fn?: string;
}

export interface EvidenceEntry {
  /** 指纹，同一错误重复出现时复用一个 id */
  id: string;
  kind: EvidenceKind;
  severity: 'blocking' | 'warning' | 'info';
  status: 'open' | 'resolved' | 'abandoned';
  signature: string;
  /** 短证据：原文，不做任何改写 */
  verbatim?: string;
  /** 长证据：保留首尾原文 */
  excerpt?: { head: string; tail: string };
  frames?: EvidenceFrame[];
  numbers?: Array<{ label: string; value: string }>;
  paths?: string[];
  command?: string;
  testName?: string;
  /** 完整输出/日志的取回方式 */
  rawRef?: { type: 'call_id' | 'job_id' | 'log_file' | 'message'; value: string };
  occurrences: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface ExtractOptions {
  callId?: string;
  toolName?: string;
  command?: string;
  exitCode?: number;
}

const SHORT_MAX_CHARS = 4_000;
const SHORT_MAX_LINES = 40;
const HEAD_LINES = 20;
const TAIL_LINES = 40;
const MAX_EVIDENCE = 50;

const ERROR_RE = /\b(?:[A-Za-z_$][\w$]*(?:Error|Exception)|panic:|AssertionError)\b|Traceback \(most recent call last\)|^\s*Error:/m;
const TEST_FAIL_RE = /\b(?:[1-9]\d*\s+(?:failed|failing)|FAILED\s+\S+|✗|✘)\b/i;
const WARN_RE = /\bWARN(?:ING)?\b/;

function looksLikeError(content: string, exitCode?: number): boolean {
  if (exitCode !== undefined && exitCode !== 0) return true;
  return ERROR_RE.test(content) || TEST_FAIL_RE.test(content);
}

function extractFrames(content: string): EvidenceFrame[] {
  const frames: EvidenceFrame[] = [];
  const add = (file: string, line: string, column?: string, fn?: string) => {
    const n = Number(line);
    if (!file || !Number.isFinite(n)) return;
    frames.push({ file, line: n, ...(column ? { column: Number(column) } : {}), ...(fn ? { fn } : {}) });
  };

  for (const m of content.matchAll(/at\s+(?:async\s+)?([^\s(]+)\s+\(([^()]+?):(\d+):(\d+)\)/g)) {
    add(m[2], m[3], m[4]);
  }
  for (const m of content.matchAll(/at\s+([^\s:()]+):(\d+):(\d+)/g)) {
    add(m[1], m[2], m[3]);
  }
  for (const m of content.matchAll(/File\s+"([^"]+)",\s+line\s+(\d+)/g)) {
    add(m[1], m[2]);
  }
  for (const m of content.matchAll(/([A-Za-z]:[\\/][^\s:()]+|\/[^\s:()]+)\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|java|rs|rb|php):(\d+)(?::(\d+))?/g)) {
    add(m[1] + (m[0].match(/\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|java|rs|rb|php)/)?.[0] ?? ''), m[2], m[3]);
  }

  const seen = new Set<string>();
  return frames.filter((f) => {
    const key = `${f.file}:${f.line}:${f.column ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 20);
}

function extractNumbers(content: string): Array<{ label: string; value: string }> {
  const out: Array<{ label: string; value: string }> = [];
  const expected = content.match(/(?:expected|Expected)\s+(.+?)\s+(?:to be|to equal|but got|received|got|actual(?:ly)?)\s+(.+)/);
  if (expected) {
    out.push({ label: 'expected', value: expected[1].trim().slice(0, 80) });
    out.push({ label: 'actual', value: expected[2].trim().slice(0, 80) });
  }
  const failed = content.match(/(\d+)\s+(?:failed|failing)/i);
  if (failed) out.push({ label: 'failed', value: failed[1] });
  const exit = content.match(/exit code\s+(-?\d+)/i);
  if (exit) out.push({ label: 'exit_code', value: exit[1] });
  const seen = new Set<string>();
  return out.filter((n) => {
    const key = `${n.label}=${n.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 12);
}

function extractPaths(content: string): string[] {
  const paths = new Set<string>();
  for (const m of content.matchAll(/([A-Za-z]:[\\/][^\s"'()]+|\/(?:[\w.-]+\/)+[\w.-]+)/g)) {
    const value = m[1].replace(/[.,;:]+$/, '');
    if (value.length > 3 && value.length < 300) paths.add(value);
  }
  return [...paths].slice(0, 20);
}

function signatureOf(content: string, kind: EvidenceKind): string {
  const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const candidate = lines.find((line) =>
    /\b(?:[A-Za-z_$][\w$]*(?:Error|Exception)|panic:|AssertionError)\b/.test(line)
    || /^FAILED\b/.test(line)
    || /^Error:/.test(line));
  return (candidate ?? lines[0] ?? 'unknown error').slice(0, 300);
}

function testNameOf(content: string): string | undefined {
  const m = content.match(/(?:FAILED|✗|✘|●)\s*([^\n]{1,160})/);
  return m ? m[1].trim() : undefined;
}

function normalizeForFingerprint(value: string): string {
  return value
    .replace(/0x[0-9a-f]+/gi, '0xADDR')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\b/g, '<time>')
    .replace(/(?:\/tmp\/|[A-Za-z]:\\[^\s:]+\\Temp\\)[^\s)]+/gi, '<tmp>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|MB|GB)\b/g, '<duration>')
    .replace(/\s+/g, ' ')
    .trim();
}

function fingerprint(kind: EvidenceKind, signature: string, frame?: EvidenceFrame): string {
  const raw = `${kind}|${normalizeForFingerprint(signature)}|${frame?.file ?? ''}:${frame?.line ?? ''}`;
  return `E${createHash('sha1').update(raw).digest('hex').slice(0, 8)}`;
}

function headOf(content: string): string {
  return content.split(/\r?\n/).slice(0, HEAD_LINES).join('\n').slice(0, 2_500);
}

function tailOf(content: string): string {
  return content.split(/\r?\n/).slice(-TAIL_LINES).join('\n').slice(-3_500);
}

export function extractEvidenceFromToolResult(content: string, opts: ExtractOptions = {}): EvidenceEntry[] {
  if (!content || !looksLikeError(content, opts.exitCode)) return [];

  const kind: EvidenceKind = TEST_FAIL_RE.test(content)
    ? 'failing_test'
    : ERROR_RE.test(content) ? 'exception' : 'tool_error';
  const frames = extractFrames(content);
  const numbers = extractNumbers(content);
  const paths = [...new Set([...frames.map((f) => f.file), ...extractPaths(content)])].slice(0, 20);
  const signature = signatureOf(content, kind);
  const now = Date.now();

  const entry: EvidenceEntry = {
    id: fingerprint(kind, signature, frames[0]),
    kind,
    severity: 'blocking',
    status: 'open',
    signature,
    occurrences: 1,
    firstSeenAt: now,
    lastSeenAt: now,
    ...(frames.length > 0 ? { frames: frames.slice(0, 12) } : {}),
    ...(numbers.length > 0 ? { numbers } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(opts.command ? { command: opts.command } : {}),
    ...(testNameOf(content) ? { testName: testNameOf(content) } : {}),
    ...(opts.callId ? { rawRef: { type: 'call_id' as const, value: opts.callId } } : {}),
  };

  if (content.length <= SHORT_MAX_CHARS && content.split(/\r?\n/).length <= SHORT_MAX_LINES) {
    entry.verbatim = content;
  } else {
    entry.excerpt = { head: headOf(content), tail: tailOf(content) };
  }

  return [entry];
}

/** 从一批消息里抽取证据（进入锚点时只处理 delta） */
export function extractEvidenceFromMessages(messages: ChatMessage[]): EvidenceEntry[] {
  const calls = new Map<string, { name: string; command?: string }>();
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.tool_calls) continue;
    for (const call of msg.tool_calls) {
      let command: string | undefined;
      try {
        const args = JSON.parse(call.function.arguments);
        if (typeof args?.command === 'string') command = args.command;
      } catch {
        // arguments 不是合法 JSON 时忽略
      }
      calls.set(call.id, { name: call.function.name, command });
    }
  }

  const found: EvidenceEntry[] = [];
  for (const msg of messages) {
    if (msg.role !== 'tool' || !msg.content) continue;
    const meta = msg.tool_call_id ? calls.get(msg.tool_call_id) : undefined;
    found.push(...extractEvidenceFromToolResult(msg.content, {
      callId: msg.tool_call_id,
      toolName: meta?.name,
      command: meta?.command,
    }));
  }
  return mergeEvidence([], found);
}

export function mergeEvidence(prev: EvidenceEntry[] = [], incoming: EvidenceEntry[] = []): EvidenceEntry[] {
  const map = new Map<string, EvidenceEntry>();
  for (const entry of prev) map.set(entry.id, { ...entry });

  for (const inc of incoming) {
    const cur = map.get(inc.id);
    if (!cur) {
      map.set(inc.id, { ...inc });
      continue;
    }
    cur.occurrences += inc.occurrences;
    cur.lastSeenAt = Math.max(cur.lastSeenAt, inc.lastSeenAt);
    if (inc.status === 'open') cur.status = 'open';
    if (inc.severity === 'blocking') cur.severity = 'blocking';
    if (!cur.verbatim || (inc.verbatim && inc.verbatim.length > cur.verbatim.length)) {
      if (inc.verbatim) cur.verbatim = inc.verbatim;
    }
    if (inc.excerpt) cur.excerpt = inc.excerpt;
    cur.frames = mergeFrames(cur.frames, inc.frames);
    cur.numbers = mergeKeyed(cur.numbers, inc.numbers, 'label');
    cur.paths = [...new Set([...(cur.paths ?? []), ...(inc.paths ?? [])])].slice(0, 20);
    if (!cur.command && inc.command) cur.command = inc.command;
    if (!cur.testName && inc.testName) cur.testName = inc.testName;
    if (!cur.rawRef && inc.rawRef) cur.rawRef = inc.rawRef;
  }

  return [...map.values()]
    .sort((a, b) => {
      const open = Number(b.status === 'open') - Number(a.status === 'open');
      return open || b.lastSeenAt - a.lastSeenAt;
    })
    .slice(0, MAX_EVIDENCE);
}

function mergeFrames(a?: EvidenceFrame[], b?: EvidenceFrame[]): EvidenceFrame[] | undefined {
  if (!a && !b) return undefined;
  const map = new Map<string, EvidenceFrame>();
  for (const f of [...(a ?? []), ...(b ?? [])]) map.set(`${f.file}:${f.line}:${f.column ?? ''}`, f);
  return [...map.values()].slice(0, 12);
}

function mergeKeyed<T extends Record<string, string>>(a: T[] | undefined, b: T[] | undefined, key: keyof T): T[] | undefined {
  if (!a && !b) return undefined;
  const map = new Map<string, T>();
  for (const item of [...(a ?? []), ...(b ?? [])]) map.set(String(item[key]), item);
  return [...map.values()].slice(0, 12);
}

function rawRefLabel(entry: EvidenceEntry): string | undefined {
  if (!entry.rawRef) return undefined;
  const { type, value } = entry.rawRef;
  if (type === 'call_id') return `call_id="${value}"（可用 lookup_history 取回）`;
  if (type === 'job_id') return `job_id="${value}"（可用 job_output 取回）`;
  return value;
}

/** L1 截断时使用的“证据信封”：保留关键现场，而不是只留开头 1000 字 */
export function renderEvidenceEnvelope(entry: EvidenceEntry, maxChars = 4_000): string {
  const parts: string[] = [`[证据保留] ${entry.signature}`];
  if (entry.frames?.length) {
    parts.push(`位置: ${entry.frames.slice(0, 3).map((f) => `${f.file}:${f.line}${f.column ? `:${f.column}` : ''}`).join(' | ')}`);
  }
  if (entry.numbers?.length) {
    parts.push(`关键数字: ${entry.numbers.map((n) => `${n.label}=${n.value}`).join('; ')}`);
  }
  const ref = rawRefLabel(entry);
  if (ref) parts.push(`完整输出: ${ref}`);
  if (entry.verbatim) {
    parts.push('原文:', entry.verbatim.slice(0, 2_500));
  } else if (entry.excerpt) {
    parts.push('开头:', entry.excerpt.head, '...', '结尾:', entry.excerpt.tail);
  }
  return parts.join('\n').slice(0, maxChars);
}

/** 渲染进 Anchor 的证据区（只读、原文优先） */
export function renderEvidenceSection(entries: EvidenceEntry[] = [], maxChars = 4_000): string {
  const visible = entries
    .filter((e) => e.status !== 'resolved')
    .sort((a, b) => Number(b.severity === 'blocking') - Number(a.severity === 'blocking'))
    .slice(0, 12);
  if (visible.length === 0) return '';

  const lines: string[] = ['⚠️ 未解决的错误（原文，勿改写）'];
  let used = 0;
  for (const entry of visible) {
    const block: string[] = [`[${entry.id}] ${entry.signature}`];
    if (entry.frames?.length) {
      block.push(`  位置: ${entry.frames.slice(0, 3).map((f) => `${f.file}:${f.line}`).join(' | ')}`);
    }
    if (entry.numbers?.length) {
      block.push(`  关键数字: ${entry.numbers.map((n) => `${n.label}=${n.value}`).join('; ')}`);
    }
    if (entry.verbatim) {
      block.push(`  原文: ${entry.verbatim.slice(0, 1_000).replace(/\n/g, '\n  ')}`);
    } else if (entry.excerpt) {
      block.push(`  开头: ${entry.excerpt.head.split('\n').slice(0, 3).join(' / ')}`);
      block.push(`  结尾: ${entry.excerpt.tail.split('\n').slice(-4).join(' / ')}`);
    }
    const ref = rawRefLabel(entry);
    if (ref) block.push(`  完整输出: ${ref}`);
    const text = block.join('\n');
    if (used + text.length > maxChars) {
      // 预算不够时退化成一行，但签名/位置/handle 必须留下
      const position = entry.frames?.[0] ? ` @ ${entry.frames[0].file}:${entry.frames[0].line}` : '';
      const compact = `[${entry.id}] ${entry.signature}${position}${ref ? `（${ref}）` : ''}`;
      if (used + compact.length <= maxChars) {
        lines.push(compact);
        used += compact.length;
      }
      break;
    }
    lines.push(text);
    used += text.length;
  }
  return lines.join('\n');
}

/** 覆盖消息的校验 hash（用于发现 transcript 被截断/改写） */
export function hashCoveredMessage(msg: ChatMessage): string {
  const calls = msg.tool_calls?.map((c) => `${c.id}:${c.function.name}`).join(',') ?? '';
  return createHash('sha1')
    .update(`${msg.role}\u0000${msg.tool_call_id ?? ''}\u0000${calls}\u0000${msg.content ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}
