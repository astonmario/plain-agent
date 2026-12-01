/**
 * 等待子任务（P3-D child_completed）
 *
 * 父任务在 `wait_subagent` 之前先检查子任务是否还在跑：
 * - 还有 queued/running 的子任务：抛出本错误，编排器把父任务停到 waiting_child
 *   并释放租约；子任务结束时由 SubagentRuntime 登记 child_completed 唤醒。
 * - 全部结束：放行工具，工具直接返回结果（不阻塞 turn）。
 */

export class ChildWaitRequiredError extends Error {
  readonly name = 'ChildWaitRequiredError';

  constructor(readonly childIds: string[]) {
    super(`Waiting for ${childIds.length} child task(s): ${childIds.join(', ')}`);
  }
}

export function isChildWaitRequiredError(error: unknown): error is ChildWaitRequiredError {
  return error instanceof ChildWaitRequiredError;
}
