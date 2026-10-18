import type { ToolCall } from '../types';

export type TaskCheckpointPhase = 'ready' | 'after_llm' | 'after_tools' | 'paused';
export type TaskCheckpointAction =
  | 'continue'
  | 'complete'
  | 'wait_child'
  | 'wait_user'
  | 'blocked';

export interface TaskCheckpoint {
  id: string;
  taskId: string;
  attempt: number;
  iteration: number;
  /** 已持久化的非 system 消息数量，用于定位恢复时的 transcript 边界。 */
  transcriptCursor: number;
  /** 描述崩溃发生在哪个执行边界，以及恢复后应采取的动作。 */
  state: {
    phase: TaskCheckpointPhase;
    nextAction: TaskCheckpointAction;
    pendingChildIds: string[];
    pendingJobIds: string[];
    /** after_llm 阶段尚未执行或确认结果的模型工具调用。 */
    pendingToolCalls?: ToolCall[];
    contextSummary?: string;
  };
  summary: string;
  createdAt: number;
}
