import { PlainAgent } from '../agent';
import type { AgentConfig } from '../types';

/** 按配置创建 Runtime（当前实现即 PlainAgent） */
export function createRuntime(config: AgentConfig): PlainAgent {
  return new PlainAgent(config);
}
