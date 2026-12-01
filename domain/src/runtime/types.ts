import type { AgentEvent, ChatMessage } from '../types';
import type { ReplayOptions, ReplayResult } from './replay';

/**
 * Runtime 的最小接口：适配器只依赖这些能力，不直接碰 Agent 内部。
 * P0 阶段先让 PlainAgent 结构化满足；后续调度/观测能力在这里扩展。
 */
export interface AgentRuntime {
  /** 一次 Runtime 提交的追踪 ID，所有事件共享 */
  readonly traceId: string;
  /** 提交任务；返回最终结果文本 */
  submit(task: string, taskId?: string): Promise<string>;
  /** 取消指定任务；不传则取消全部 */
  cancel(taskId?: string): void;
  /** 订阅事件 */
  on(event: 'event', listener: (event: AgentEvent) => void): this;
  /** 读取当前会话历史 */
  getMessages(full?: boolean): ChatMessage[];
  /** 正在运行的任务 ID */
  getRunningTasks(): string[];
  /** 从存储加载历史（可选） */
  loadHistory?(): Promise<number>;
  /** 压缩历史（可选） */
  compressHistory?(quick?: boolean): Promise<void>;
  /** 历史用量（可选） */
  getHistoryUsage?(useCompressed?: boolean): unknown;
  /**
   * 用 llm_calls 记录回放指定任务（可选）。
   * 只产出轨迹与差异，不修改任务状态、不写持久化数据。
   */
  replay?(taskId: string, options?: ReplayOptions): Promise<ReplayResult>;
  /** 释放资源 */
  destroy(): void;
}

export interface RuntimeSubmitOptions {
  taskId?: string;
}
