import type { AgentEvent } from '../types';

export interface EventMetaState {
  traceId: string;
  seq: number;
}

/**
 * 给事件补齐 traceId / seq / taskId。
 * 已存在的字段不覆盖：子 Agent 可以继承父级的 traceId，任务事件保留自己的 taskId。
 */
export function stampEvent(
  event: AgentEvent,
  meta: EventMetaState,
  taskId?: string,
): AgentEvent {
  return {
    ...event,
    traceId: event.traceId ?? meta.traceId,
    taskId: event.taskId ?? taskId,
    seq: event.seq ?? ++meta.seq,
  } as AgentEvent;
}
