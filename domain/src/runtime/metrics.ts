/**
 * 进程内指标注册表（Prometheus 文本格式）
 *
 * 为什么放在 domain：计数点在 LLM / 工具调用的核心路径上，
 * 适配器（server / desktop）只负责把 `render()` 的结果暴露成端点。
 *
 * 只做单进程、零外部依赖的聚合：多实例部署时由 Prometheus 侧按 instance 求和。
 */

export type MetricType = 'counter' | 'gauge' | 'histogram';

/** 标签值统一转字符串；undefined / 空串视为"没有这个标签" */
export type MetricLabels = Record<string, string | number | undefined>;

/** 毫秒级耗时的默认桶 */
const DURATION_BUCKETS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];

interface Series {
  labels: Record<string, string>;
  /** counter / gauge 用 */
  value: number;
  /** histogram：累积桶计数（已累加，直接输出即可） */
  bucketCounts?: number[];
  sum?: number;
  count?: number;
}

interface MetricDef {
  name: string;
  help: string;
  type: MetricType;
  /** histogram 的桶边界（升序，毫秒） */
  buckets?: number[];
  series: Map<string, Series>;
}

/** 标签名排序后序列化，保证同一组标签总落在同一个 key 上 */
function labelKey(labels: Record<string, string>): string {
  return Object.keys(labels)
    .sort()
    .map((name) => `${name}="${labels[name]}"`)
    .join(',');
}

function normalizeLabels(labels?: MetricLabels): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(labels ?? {})) {
    if (value === undefined || value === '') continue;
    out[name] = String(value)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n');
  }
  return out;
}

/**
 * 指标注册表。
 *
 * 用法：
 *   metrics.inc('tool_calls_total', '工具调用次数', { tool: 'bash', status: 'ok' });
 *   metrics.set('queue_depth', '排队任务数', 3);
 *   metrics.observe('llm_call_duration_ms', 'LLM 调用耗时', elapsed, { model });
 */
export class MetricsRegistry {
  private readonly metrics = new Map<string, MetricDef>();

  /** 计数器累加（默认 +1） */
  inc(name: string, help: string, labels?: MetricLabels, value = 1): void {
    const series = this.series(name, help, 'counter', labels);
    series.value += value;
  }

  /** 瞬时值覆盖（队列深度这类拼装时计算的值） */
  set(name: string, help: string, value: number, labels?: MetricLabels): void {
    this.series(name, help, 'gauge', labels).value = value;
  }

  /** 直方图观察一次耗时；桶边界只在首次创建时确定 */
  observe(
    name: string,
    help: string,
    value: number,
    labels?: MetricLabels,
    buckets: number[] = DURATION_BUCKETS,
  ): void {
    const def = this.definition(name, help, 'histogram', buckets);
    const series = this.seriesOf(def, labels);
    if (!series.bucketCounts) {
      series.bucketCounts = new Array(def.buckets!.length).fill(0);
      series.sum = 0;
      series.count = 0;
    }
    const limits = def.buckets!;
    for (let i = 0; i < limits.length; i++) {
      if (value <= limits[i]) series.bucketCounts[i]++;
    }
    series.sum = (series.sum ?? 0) + value;
    series.count = (series.count ?? 0) + 1;
  }

  /** 读取某个序列的当前值（测试断言用；histogram 返回样本数） */
  get(name: string, labels?: MetricLabels): number {
    const def = this.metrics.get(name);
    if (!def) return 0;
    const key = labelKey(normalizeLabels(labels));
    const series = def.series.get(key);
    if (!series) return 0;
    return def.type === 'histogram' ? series.count ?? 0 : series.value;
  }

  /** 清空所有指标（测试隔离用） */
  reset(): void {
    this.metrics.clear();
  }

  /** 渲染成 Prometheus 文本格式（0.0.4） */
  render(): string {
    const blocks: string[] = [];
    for (const def of this.metrics.values()) {
      const lines = [`# HELP ${def.name} ${def.help}`, `# TYPE ${def.name} ${def.type}`];
      for (const series of def.series.values()) {
        const suffix = renderLabels(series.labels);
        if (def.type !== 'histogram') {
          lines.push(`${def.name}${suffix} ${series.value}`);
          continue;
        }
        const counts = series.bucketCounts ?? [];
        const limits = def.buckets ?? [];
        limits.forEach((limit, i) => {
          lines.push(`${def.name}_bucket${mergeLabel(series.labels, `le="${limit}"`)} ${counts[i] ?? 0}`);
        });
        lines.push(`${def.name}_bucket${mergeLabel(series.labels, 'le="+Inf"')} ${series.count ?? 0}`);
        lines.push(`${def.name}_sum${suffix} ${series.sum ?? 0}`);
        lines.push(`${def.name}_count${suffix} ${series.count ?? 0}`);
      }
      blocks.push(lines.join('\n'));
    }
    return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
  }

  private definition(
    name: string,
    help: string,
    type: MetricType,
    buckets?: number[],
  ): MetricDef {
    const existing = this.metrics.get(name);
    if (existing) return existing;
    const def: MetricDef = {
      name,
      help,
      type,
      buckets: type === 'histogram' ? buckets ?? DURATION_BUCKETS : undefined,
      series: new Map(),
    };
    this.metrics.set(name, def);
    return def;
  }

  private series(
    name: string,
    help: string,
    type: MetricType,
    labels?: MetricLabels,
  ): Series {
    return this.seriesOf(this.definition(name, help, type), labels);
  }

  private seriesOf(def: MetricDef, labels?: MetricLabels): Series {
    const normalized = normalizeLabels(labels);
    const key = labelKey(normalized);
    let series = def.series.get(key);
    if (!series) {
      series = { labels: normalized, value: 0 };
      def.series.set(key, series);
    }
    return series;
  }
}

function renderLabels(labels: Record<string, string>): string {
  const key = labelKey(labels);
  return key ? `{${key}}` : '';
}

/** histogram 的桶行需要把 `le` 追加到已有标签后面 */
function mergeLabel(labels: Record<string, string>, extra: string): string {
  const key = labelKey(labels);
  return key ? `{${key},${extra}}` : `{${extra}}`;
}

/** 全局默认注册表：核心路径直接写它，适配器按需渲染 */
export const metrics = new MetricsRegistry();
