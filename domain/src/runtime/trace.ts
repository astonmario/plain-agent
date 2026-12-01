/**
 * Trace 原语：span / tracer / W3C traceparent
 *
 * 一次 Runtime 提交对应一个 traceId；trace 内每个可观测动作（LLM 调用、工具执行）
 * 是一个 span。这里只做「构造 + 记录」，落库由 SpanSink（TaskStore）负责，
 * 因此 domain 不依赖具体存储，CLI / Server / Desktop 都能复用。
 */

import { randomBytes } from 'node:crypto';

export type SpanStatus = 'ok' | 'error' | 'cancelled';

export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  taskId?: string;
  sessionId?: string;
  name: string;
  /** epoch ms */
  start: number;
  /** epoch ms；未结束时为空（当前实现只在结束时产出记录） */
  end?: number;
  durationMs?: number;
  status?: SpanStatus;
  attrs?: Record<string, unknown>;
}

/** span 落库出口；存储实现方自己决定同步还是异步 */
export interface SpanSink {
  saveSpan(span: SpanRecord): Promise<void> | void;
}

export interface TracerOptions {
  traceId: string;
  taskId?: string;
  sessionId?: string;
  /** 根 span 的父级（从上游 traceparent 继承时使用） */
  parentSpanId?: string;
  sink?: SpanSink;
  /** 内存中保留的最大 span 数，默认 2000；超出丢弃最旧的 */
  maxRecords?: number;
}

/** W3C traceparent：version-traceid-spanid-flags */
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** 32 位十六进制 traceId，与 W3C 对齐 */
export function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

/** 16 位十六进制 spanId，与 W3C 对齐 */
export function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

/**
 * 解析 `traceparent` 头。
 * 只接受合法格式；全零 traceId/spanId 与 version=ff 按规范视为无效，
 * 无效时返回 null，由调用方生成新的 trace。
 */
export function parseTraceparent(
  value?: string | null,
): { traceId: string; parentSpanId: string } | null {
  const raw = value?.trim().toLowerCase();
  if (!raw) return null;
  const match = TRACEPARENT_RE.exec(raw);
  if (!match) return null;
  const [, version, traceId, spanId] = match;
  if (version === 'ff') return null;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return { traceId, parentSpanId: spanId };
}

/** 生成下发给调用方的 traceparent（sampled 位固定为 01） */
export function formatTraceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-01`;
}

export class Span {
  readonly id: string;
  private ended = false;
  private recordValue?: SpanRecord;

  constructor(
    private readonly tracer: Tracer,
    readonly name: string,
    readonly parentSpanId: string | undefined,
    private readonly startedAt: number,
    private readonly attrs: Record<string, unknown> = {},
  ) {
    this.id = newSpanId();
  }

  /** 结束并落库；重复调用无副作用（只保留第一次的结局） */
  end(options: { status?: SpanStatus; attrs?: Record<string, unknown> } = {}): SpanRecord | null {
    if (this.ended) return this.recordValue ?? null;
    this.ended = true;
    const end = Date.now();
    const record: SpanRecord = {
      traceId: this.tracer.traceId,
      spanId: this.id,
      parentSpanId: this.parentSpanId,
      taskId: this.tracer.taskId,
      sessionId: this.tracer.sessionId,
      name: this.name,
      start: this.startedAt,
      end,
      durationMs: end - this.startedAt,
      status: options.status ?? 'ok',
      attrs: { ...this.attrs, ...options.attrs },
    };
    this.recordValue = record;
    this.tracer.add(record);
    return record;
  }
}

/**
 * 一个 trace 的 span 工厂。
 *
 * 内存里保留最近的 span（便于测试与 /api 查询同进程数据），
 * 同时通过 sink 落库；落库失败只影响可观测，不影响主流程。
 */
export class Tracer {
  readonly traceId: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly parentSpanId?: string;
  private readonly sink?: SpanSink;
  private readonly maxRecords: number;
  private readonly records: SpanRecord[] = [];

  constructor(options: TracerOptions) {
    this.traceId = options.traceId;
    this.taskId = options.taskId;
    this.sessionId = options.sessionId;
    this.parentSpanId = options.parentSpanId;
    this.sink = options.sink;
    this.maxRecords = Math.max(1, options.maxRecords ?? 2000);
  }

  /** 开一个 span；不传 parentSpanId 时挂到 tracer 的根父级下 */
  startSpan(
    name: string,
    attrs?: Record<string, unknown>,
    parentSpanId: string | undefined = this.parentSpanId,
  ): Span {
    return new Span(this, name, parentSpanId, Date.now(), attrs);
  }

  /** 已产出的 span 快照（按结束顺序） */
  get spans(): SpanRecord[] {
    return this.records.slice();
  }

  /** @internal Span.end 调用 */
  add(record: SpanRecord): void {
    this.records.push(record);
    if (this.records.length > this.maxRecords) {
      this.records.splice(0, this.records.length - this.maxRecords);
    }
    if (!this.sink) return;
    try {
      void Promise.resolve(this.sink.saveSpan(record)).catch(() => {
        // span 落库失败不影响任务；下一次还有机会
      });
    } catch {
      // 同步抛错同样吞掉
    }
  }
}
