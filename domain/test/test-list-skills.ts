/**
 * list_skills 工具测试
 * 运行：pnpm --filter @plain-agent/domain exec tsx test/test-list-skills.ts
 */

import assert from 'node:assert/strict';
import { listSkillsTool } from '../src/tools/skill';
import type { ToolContext } from '../src/types';

const ctx = {
  skills: new Map([
    ['demo', { name: 'demo', description: '示例技能', content: '', origin: 'global' }],
    ['proj', { name: 'proj', description: '项目技能', content: '', origin: 'project' }],
  ]),
} as unknown as ToolContext;

const text = await listSkillsTool.handler({}, ctx);
assert.match(text, /<available_skills>/);
assert.match(text, /demo: 示例技能/);
assert.match(text, /proj（项目级）: 项目技能/);

const empty = await listSkillsTool.handler({}, { skills: new Map() } as unknown as ToolContext);
assert.equal(empty, '当前没有可用技能。');

console.log('PASS test-list-skills');
