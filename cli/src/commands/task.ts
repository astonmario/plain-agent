/**
 * CLI 子命令：task
 *
 * 长任务（持久化 TaskRecord）的观察与操作入口。
 * 只读命令（list/status）不需要 API Key；resume 需要，因为它真的要跑模型。
 *
 * 命令：
 *   agent task list    [--limit N] [--status <s,s>] [--session <id>] [--json]
 *   agent task status  <id> [--json]
 *   agent task resume  <id>
 *   agent task cancel  <id>
 *   agent task help
 */

import type {
  TaskApprovalRecord,
  TaskEventRecord,
  TaskOrchestrator,
  TaskProcessRecord,
  TaskRecord,
  TaskStore,
  TaskStatus,
  TaskVerificationRecord,
} from '@plain-agent/domain';

export interface TaskCommandDeps {
  taskStore: TaskStore;
  /** 懒提供给 resume/cancel；list/status 不会使用它 */
  createOrchestrator: () => TaskOrchestrator;
  /** 当前任务库文件路径，用于帮助信息 */
  dbPath?: string;
}

const STATUS_ICON: Record<TaskStatus, string> = {
  queued: '⏳',
  running: '▶️ ',
  waiting_child: '👶',
  waiting_process: '🔧',
  waiting_user: '🙋',
  blocked: '🚫',
  verifying: '🔍',
  paused: '⏸️ ',
  completed: '✅',
  failed: '❌',
  cancelled: '⛔',
};

const PROCESS_ICON: Record<string, string> = {
  starting: '◻️ ',
  running: '▶️ ',
  completed: '✅',
  failed: '❌',
  cancelled: '⛔',
  unknown: '❓',
};

function formatTime(ts?: number): string {
  if (!ts) return '-';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function printApprovals(records: TaskApprovalRecord[]): void {
  if (records.length === 0) {
    console.log('  没有审批记录。');
    return;
  }
  for (const record of records) {
    const icon = record.status === 'pending'
      ? '⏳'
      : record.status === 'allowed'
        ? '✅'
        : record.status === 'denied'
          ? '🚫'
          : '⌛';
    const decided = record.decidedAt ? `，决策于 ${formatTime(record.decidedAt)}` : '';
    const by = record.decidedBy ? `（${record.decidedBy}）` : '';
    console.log(`  ${icon} ${pad(record.status, 10)} ${record.id.slice(0, 8)}  ${describeApprovalRow(record)}`);
    console.log(`     attempt ${record.attempt}${record.callId ? `，callId ${record.callId}` : ''}${decided}${by}`);
    if (record.expiresAt && record.status === 'pending') {
      console.log(`     过期: ${formatTime(record.expiresAt)}`);
    }
    if (record.reason) console.log(`     原因: ${truncate(record.reason, 100)}`);
  }
}

function describeApprovalRow(record: TaskApprovalRecord): string {
  if (record.kind === 'question') {
    return truncate(record.questionsJson ?? '(问题已丢失)', 60);
  }
  const args = record.argsJson ? safeJson(record.argsJson) : '';
  return truncate(`${record.tool ?? 'tool'} ${args}`, 60);
}

function safeJson(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Object.entries(parsed)
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join(' ');
  } catch {
    return raw;
  }
}

function relativeTime(ts?: number): string {
  if (!ts) return '-';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function truncate(text: string, width: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (single.length <= width) return single;
  return `${single.slice(0, Math.max(0, width - 1))}…`;
}

function charWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  // 变体选择符 / 零宽连接符不占位
  if (code === 0xfe0f || code === 0x200d) return 0;
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x2600 && code <= 0x27bf)
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += charWidth(char);
  return width;
}

function pad(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

/** 按列宽拼一行：每列后再补一个空格做分隔 */
function row(cells: Array<[string, number]>): string {
  return cells
    .map(([text, width]) => (width > 0 ? `${pad(text, width)} ` : text))
    .join('');
}

function describeLease(task: TaskRecord): string {
  if (!task.leaseOwner) return '无（未持有租约）';
  const expired = task.leaseUntil !== undefined && task.leaseUntil <= Date.now();
  const until = task.leaseUntil ? formatTime(task.leaseUntil) : '未知';
  return `${task.leaseOwner}（到期 ${until}${expired ? '，已过期' : ''}）`;
}

function printEvents(events: TaskEventRecord[]): void {
  if (events.length === 0) {
    console.log('  没有事件记录。');
    return;
  }
  for (const event of events) {
    const data = JSON.stringify(event.data);
    console.log(
      `  ${formatTime(event.createdAt)}  ${pad(event.type, 26)} ${truncate(data, 90)}`,
    );
  }
}

function printProcesses(records: TaskProcessRecord[]): void {
  if (records.length === 0) {
    console.log('  没有后台进程记录。');
    return;
  }
  for (const record of records) {
    const icon = PROCESS_ICON[record.status] ?? '·';
    const exit = record.exitCode === undefined || record.exitCode === null
      ? ''
      : ` exit=${record.exitCode}`;
    const consumed = record.consumedAt ? '，结果已回注' : '';
    console.log(
      `  ${icon} ${pad(record.status, 10)} ${record.callId}` +
      `（attempt ${record.attempt}，pid ${record.pid ?? '-'}${exit}${consumed}）`,
    );
    console.log(`     命令: ${truncate(record.command, 100)}`);
    if (record.logPath) console.log(`     日志: ${record.logPath}`);
    if (record.error) console.log(`     原因: ${truncate(record.error, 120)}`);
    if (record.outputTail?.trim()) {
      const tail = record.outputTail.trimEnd().split('\n').slice(-5);
      for (const line of tail) console.log(`     │ ${truncate(line, 110)}`);
    }
  }
}

function printVerifications(records: TaskVerificationRecord[]): void {
  if (records.length === 0) {
    console.log('  没有验证记录（策略为 off，或任务还没走到 verifying）。');
    return;
  }
  for (const record of records) {
    console.log(`  ${pad(record.status, 12)} attempt ${record.attempt}  verificationId=${record.id.slice(0, 8)}`);
    for (const check of record.checks) {
      const exit = check.exitCode === undefined || check.exitCode === null ? '' : ` exit=${check.exitCode}`;
      const duration = check.durationMs === undefined ? '' : ` ${check.durationMs}ms`;
      console.log(`     ${pad(`[${check.index}] ${check.name}`, 34)} ${pad(check.status, 12)}${exit}${duration}`);
      if (check.error) console.log(`         ${truncate(check.error, 110)}`);
      if (check.outputTail?.trim()) {
        const tail = check.outputTail.trimEnd().split('\n').slice(-3);
        for (const line of tail) console.log(`         │ ${truncate(line, 105)}`);
      }
    }
    if (record.error) console.log(`     失败原因: ${truncate(record.error, 120)}`);
    if (record.changedFiles.length > 0) {
      console.log(`     变更文件: ${record.changedFiles.slice(0, 8).join(', ')}${record.changedFiles.length > 8 ? ' …' : ''}`);
    }
  }
}

/** 支持 8 位短 ID 前缀；必须唯一 */
async function resolveTaskId(taskStore: TaskStore, input: string): Promise<string | null> {
  const tasks = await taskStore.listTasks();
  if (tasks.some(task => task.id === input)) return input;
  const matches = tasks.filter(task => task.id.startsWith(input));
  if (matches.length === 1) return matches[0].id;
  if (matches.length === 0) {
    console.error(`❌ 找不到任务: ${input}`);
    const recent = tasks
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 5);
    if (recent.length > 0) {
      console.log('\n最近的任务:');
      for (const task of recent) {
        console.log(`  ${task.id.slice(0, 8)}  ${task.status}  ${truncate(task.prompt, 40)}`);
      }
    }
    return null;
  }
  console.error(`❌ 前缀 "${input}" 匹配到 ${matches.length} 个任务，请提供更长的 ID:`);
  for (const task of matches.slice(0, 8)) {
    console.log(`  ${task.id.slice(0, 12)}  ${task.status}  ${truncate(task.prompt, 40)}`);
  }
  return null;
}

async function taskListCommand(args: string[], deps: TaskCommandDeps): Promise<void> {
  const json = args.includes('--json');
  const limit = Number(readFlag(args, 'limit') ?? 20);
  const statusFlag = readFlag(args, 'status');
  const sessionId = readFlag(args, 'session');

  const statusFilter = statusFlag
    ? statusFlag.split(',').map(value => value.trim()).filter(Boolean) as TaskStatus[]
    : undefined;

  const tasks = (await deps.taskStore.listTasks({
    sessionId,
    status: statusFilter && statusFilter.length > 0
      ? statusFilter.length === 1 ? statusFilter[0] : statusFilter
      : undefined,
  })).sort((a, b) => b.updatedAt - a.updatedAt);

  const shown = Number.isFinite(limit) && limit > 0 ? tasks.slice(0, limit) : tasks;

  if (json) {
    console.log(JSON.stringify(shown, null, 2));
    return;
  }

  if (shown.length === 0) {
    console.log('没有任务。');
    console.log('用 `pnpm cli` 发一条消息就会产生持久任务（每次提交都是一个 TaskRecord）。');
    return;
  }

  console.log(`\n共 ${tasks.length} 个任务${shown.length < tasks.length ? `，显示最近 ${shown.length} 个` : ''}\n`);
  console.log(`  ${row([
    ['ID', 10],
    ['状态', 18],
    ['尝试', 8],
    ['更新时间', 14],
    ['进程', 8],
    ['提示词', 0],
  ])}`);
  console.log(`  ${'-'.repeat(96)}`);

  for (const task of shown) {
    const processes = await deps.taskStore.listProcesses(task.id);
    const openProcesses = processes.filter(record => record.status === 'starting' || record.status === 'running').length;
    const icon = STATUS_ICON[task.status] ?? '·';
    const processCell = openProcesses > 0
      ? `${openProcesses} 运行`
      : processes.length > 0
        ? `${processes.length} 个`
        : '-';
    console.log(`  ${row([
      [task.id.slice(0, 8), 10],
      [`${icon} ${task.status}`, 18],
      [`${task.attempt}/${task.maxAttempts}`, 8],
      [relativeTime(task.updatedAt), 14],
      [processCell, 8],
      [truncate(task.prompt, 50), 0],
    ])}`);
    if (task.status === 'blocked' && task.error) {
      console.log(`  ${' '.repeat(10)}└─ ${truncate(task.error, 88)}`);
    }
  }
  console.log();
  console.log('查看详情: pnpm cli task status <id>');
  if (deps.dbPath) console.log(`任务库: ${deps.dbPath}`);
  console.log();
}

async function taskStatusCommand(args: string[], deps: TaskCommandDeps): Promise<void> {
  const id = args.find(arg => !arg.startsWith('--'));
  if (!id) {
    console.error('错误: 缺少任务 ID');
    console.log('用法: pnpm cli task status <id>');
    process.exitCode = 1;
    return;
  }
  const taskId = await resolveTaskId(deps.taskStore, id);
  if (!taskId) {
    process.exitCode = 1;
    return;
  }

  const task = await deps.taskStore.getTask(taskId);
  if (!task) {
    console.error(`❌ 任务不存在: ${taskId}`);
    process.exitCode = 1;
    return;
  }

  const [events, processes, verifications, approvals] = await Promise.all([
    deps.taskStore.listEvents(task.id),
    deps.taskStore.listProcesses(task.id),
    deps.taskStore.listVerifications(task.id),
    deps.taskStore.listApprovals(task.id),
  ]);

  if (args.includes('--json')) {
    console.log(JSON.stringify({ task, events, processes, verifications, approvals }, null, 2));
    return;
  }

  const icon = STATUS_ICON[task.status] ?? '·';
  console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`${icon} 任务 ${task.id}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

  console.log(`状态    : ${task.status}`);
  console.log(`尝试    : ${task.attempt}/${task.maxAttempts}`);
  console.log(`会话    : ${task.sessionId}`);
  if (task.parentId) console.log(`父任务  : ${task.parentId}`);
  console.log(`租约    : ${describeLease(task)}`);
  console.log(`创建    : ${formatTime(task.createdAt)}`);
  console.log(`更新    : ${formatTime(task.updatedAt)}（${relativeTime(task.updatedAt)}）`);
  if (task.finishedAt) console.log(`结束    : ${formatTime(task.finishedAt)}`);
  if (task.checkpointId) console.log(`检查点  : ${task.checkpointId.slice(0, 8)}`);
  if (task.error) console.log(`错误    : ${task.error}`);
  if (task.resultSummary) console.log(`结果摘要: ${truncate(task.resultSummary, 300)}`);

  console.log(`\n提示词:\n  ${truncate(task.prompt, 1000)}`);

  if (task.verification) {
    const policy = task.verification;
    console.log(`\n验证策略: mode=${policy.mode}` +
      (policy.checks?.length ? `，${policy.checks.length} 个检查` : ''));
    for (const check of policy.checks ?? []) {
      const command = check.kind === 'command' ? `: ${check.command}` : '';
      console.log(`  · ${check.name} (${check.kind})${command}`);
    }
  } else {
    console.log('\n验证策略: 无（mode=off，完成只留 verification-skipped 事件）');
  }

  console.log(`\n── 验证记录（${verifications.length}）──`);
  printVerifications(verifications);

  console.log(`\n── 后台进程（${processes.length}）──`);
  printProcesses(processes);

  console.log(`\n── 审批（${approvals.length}）──`);
  printApprovals(approvals);

  console.log(`\n── 事件（最近 ${Math.min(events.length, 12)}/${events.length}）──`);
  printEvents(events.slice(-12));

  if (task.status === 'waiting_process' || task.status === 'waiting_user' || task.status === 'blocked') {
    console.log();
    console.log(
      task.status === 'waiting_process'
        ? '提示: 等待中。进程退出后编排器会自动唤醒；也可以 `pnpm cli task resume <id>` 主动观察一次。'
        : task.status === 'waiting_user'
          ? '提示: 等待审批。用 pnpm cli task approvals 查看待办，approve / reject 后自动唤醒。'
          : '提示: 阻塞的任务需要人工确认；确认可以安全重试后再手动处理，不要直接删库重跑。',
    );
  }
  console.log();
}

async function taskResumeCommand(args: string[], deps: TaskCommandDeps): Promise<void> {
  const id = args.find(arg => !arg.startsWith('--'));
  if (!id) {
    console.error('错误: 缺少任务 ID');
    console.log('用法: pnpm cli task resume <id>');
    process.exitCode = 1;
    return;
  }
  const taskId = await resolveTaskId(deps.taskStore, id);
  if (!taskId) {
    process.exitCode = 1;
    return;
  }

  const before = await deps.taskStore.getTask(taskId);
  if (!before) {
    console.error(`❌ 任务不存在: ${taskId}`);
    process.exitCode = 1;
    return;
  }
  if (before.status === 'completed' || before.status === 'cancelled') {
    console.log(`任务已是终态（${before.status}），不需要恢复。`);
    return;
  }

  console.log(`\n▶️  恢复任务 ${taskId.slice(0, 8)}（当前 ${before.status}）…\n`);
  const orchestrator = deps.createOrchestrator();
  try {
    const output = await orchestrator.resume(taskId);
    const after = await deps.taskStore.getTask(taskId);
    console.log(`\n最终状态: ${after?.status ?? '未知'}`);
    if (after?.error) console.log(`错误: ${after.error}`);
    if (output.trim()) console.log(`\n${output.trim()}`);
  } finally {
    orchestrator.shutdown();
  }
}

async function taskCancelCommand(args: string[], deps: TaskCommandDeps): Promise<void> {
  const id = args.find(arg => !arg.startsWith('--'));
  if (!id) {
    console.error('错误: 缺少任务 ID');
    console.log('用法: pnpm cli task cancel <id>');
    process.exitCode = 1;
    return;
  }
  const taskId = await resolveTaskId(deps.taskStore, id);
  if (!taskId) {
    process.exitCode = 1;
    return;
  }

  const orchestrator = deps.createOrchestrator();
  try {
    const cancelled = await orchestrator.cancel(taskId);
    const after = await deps.taskStore.getTask(taskId);
    if (!cancelled) {
      console.log(`未取消（当前状态 ${after?.status ?? '未知'}，可能已是终态）。`);
      return;
    }
    console.log(`⛔ 已取消任务 ${taskId.slice(0, 8)}，状态 ${after?.status ?? 'cancelled'}。`);
  } finally {
    orchestrator.shutdown();
  }
}

async function resolveApprovalId(
  taskStore: TaskStore,
  input: string,
): Promise<TaskApprovalRecord | null> {
  const direct = await taskStore.getApproval(input);
  if (direct) return direct;
  const all: TaskApprovalRecord[] = [];
  for (const task of await taskStore.listTasks()) {
    all.push(...await taskStore.listApprovals(task.id));
  }
  const matches = all.filter(record => record.id.startsWith(input));
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    console.error(`❌ 找不到审批: ${input}`);
    const pending = await taskStore.listPendingApprovals();
    if (pending.length > 0) {
      console.log('\n待决定的审批:');
      for (const record of pending) {
        console.log(`  ${record.id.slice(0, 8)}  ${record.tool ?? record.kind}  ${describeApprovalRow(record)}`);
      }
    }
    return null;
  }
  console.error(`❌ 前缀 "${input}" 匹配到 ${matches.length} 个审批，请提供更长的 ID`);
  return null;
}

async function taskApprovalsCommand(args: string[], deps: TaskCommandDeps): Promise<void> {
  const json = args.includes('--json');
  const all = args.includes('--all');
  let records: TaskApprovalRecord[];
  if (all) {
    const collected: TaskApprovalRecord[] = [];
    for (const task of await deps.taskStore.listTasks()) {
      collected.push(...await deps.taskStore.listApprovals(task.id));
    }
    records = collected.sort((a, b) => b.createdAt - a.createdAt);
  } else {
    records = await deps.taskStore.listPendingApprovals();
  }

  if (json) {
    console.log(JSON.stringify(records, null, 2));
    return;
  }

  if (records.length === 0) {
    console.log(all ? '没有任何审批记录。' : '没有待决定的审批。');
    if (!all) console.log('用 --all 查看已决策的历史记录。');
    return;
  }

  console.log(`\n${all ? '全部审批' : '待决定的审批'}（${records.length}）\n`);
  console.log(`  ${row([
    ['审批', 10],
    ['任务', 10],
    ['类型', 10],
    ['状态', 10],
    ['内容', 0],
  ])}`);
  console.log(`  ${'-'.repeat(96)}`);
  for (const record of records) {
    console.log(`  ${row([
      [record.id.slice(0, 8), 10],
      [record.taskId.slice(0, 8), 10],
      [record.kind, 10],
      [record.status, 10],
      [describeApprovalRow(record), 0],
    ])}`);
    const decided = record.decidedBy ? `，决策人 ${record.decidedBy}` : '';
    console.log(`  ${' '.repeat(10)}└─ 创建 ${formatTime(record.createdAt)}，过期 ${formatTime(record.expiresAt)}${decided}`);
  }
  console.log('\n批准: pnpm cli task approve <审批 ID>    拒绝: pnpm cli task reject <审批 ID>');
  console.log();
}

async function decideApprovalCommand(
  args: string[],
  deps: TaskCommandDeps,
  status: 'allowed' | 'denied',
  options: { answer?: string[]; label?: string } = {},
): Promise<void> {
  const verb = options.label ?? (status === 'allowed' ? '批准' : '拒绝');
  const command = options.label ? 'answer' : status === 'allowed' ? 'approve' : 'reject';
  const id = args.find(arg => !arg.startsWith('--'));
  if (!id) {
    console.error('错误: 缺少审批 ID');
    console.log(`用法: pnpm cli task ${command} <审批 ID>`);
    process.exitCode = 1;
    return;
  }
  const approval = await resolveApprovalId(deps.taskStore, id);
  if (!approval) {
    process.exitCode = 1;
    return;
  }

  const decided = await deps.taskStore.decideApproval(approval.id, {
    status,
    decidedBy: 'cli',
    answer: options.answer,
  });
  if (!decided) {
    const current = await deps.taskStore.getApproval(approval.id);
    console.log(`未生效：审批当前状态 ${current?.status ?? '未知'}（可能已决策或已过期）。`);
    return;
  }
  console.log(`${status === 'allowed' ? '✅ 已' : '🚫 已'}${verb}审批 ${approval.id.slice(0, 8)}（${approval.tool ?? approval.kind}）`);

  // P3-D：把决策登记成唤醒事件；即使本进程随后退出，下次启动也能恢复。
  try {
    await deps.taskStore.createWakeup({
      taskId: approval.taskId,
      reason: status === 'allowed' ? 'approval_granted' : 'approval_rejected',
      sourceId: approval.id,
      attempt: approval.attempt,
    });
  } catch {
    // 唤醒登记失败不影响决策本身；resume 仍会尝试推进。
  }

  const task = await deps.taskStore.getTask(approval.taskId);
  if (!task) {
    console.log('任务已不存在，审批决定已持久化。');
    return;
  }
  if (task.status !== 'waiting_user') {
    console.log(`任务当前状态 ${task.status}，无需唤醒（决定已持久化，恢复时会读到）。`);
    return;
  }
  if (args.includes('--no-resume')) {
    console.log(`未自动恢复：用 pnpm cli task resume ${task.id.slice(0, 8)} 继续。`);
    return;
  }

  console.log(`\n▶️  唤醒任务 ${task.id.slice(0, 8)}…\n`);
  const orchestrator = deps.createOrchestrator();
  try {
    const output = await orchestrator.resume(task.id);
    const after = await deps.taskStore.getTask(task.id);
    console.log(`\n最终状态: ${after?.status ?? '未知'}`);
    if (after?.error) console.log(`错误: ${after.error}`);
    if (output.trim()) console.log(`\n${output.trim()}`);
  } finally {
    orchestrator.shutdown();
  }
}

/** task answer：回答 ask_question 落库的问题，然后唤醒任务继续。 */
async function taskAnswerCommand(args: string[], deps: TaskCommandDeps): Promise<void> {
  const answers: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--answer' && args[i + 1] !== undefined) {
      answers.push(args[++i]);
    } else if (arg.startsWith('--answer=')) {
      answers.push(arg.slice('--answer='.length));
    }
  }

  const positional = args.filter(arg => !arg.startsWith('--'));
  const id = positional[0];
  const freeText = positional.slice(1).join(' ').trim();
  if (answers.length === 0 && freeText) answers.push(freeText);

  if (!id || answers.length === 0) {
    console.error('错误: 缺少审批 ID 或回答内容');
    console.log('用法: pnpm cli task answer <审批 ID> <回答文本>');
    console.log('      pnpm cli task answer <审批 ID> --answer "第一个问题" --answer "第二个问题"');
    process.exitCode = 1;
    return;
  }

  const approval = await resolveApprovalId(deps.taskStore, id);
  if (!approval) {
    process.exitCode = 1;
    return;
  }
  if (approval.kind !== 'question') {
    console.error(`❌ 审批 ${approval.id.slice(0, 8)} 是 ${approval.kind} 类型，不是提问；请用 approve / reject。`);
    process.exitCode = 1;
    return;
  }

  await decideApprovalCommand([approval.id, ...(args.includes('--no-resume') ? ['--no-resume'] : [])], deps, 'allowed', {
    answer: answers,
    label: '回答',
  });
}

function readFlag(args: string[], name: string): string | undefined {
  const eq = args.find(arg => arg.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && args[index + 1] && !args[index + 1].startsWith('--')) {
    return args[index + 1];
  }
  return undefined;
}

export async function handleTaskCommand(args: string[], deps: TaskCommandDeps): Promise<void> {
  const subcommand = args[0];

  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    console.log(`
Plain Agent - 长任务管理

用法:
  task list      [--limit N] [--status <s,s>] [--session <id>] [--json]
  task status    <id> [--json]
  task resume    <id>
  task cancel    <id>
  task approvals [--all] [--json]
  task approve   <审批 ID> [--no-resume]
  task reject    <审批 ID> [--no-resume]
  task answer    <审批 ID> <回答文本> [--answer "…" ...] [--no-resume]

参数:
  <id>          任务 ID，支持唯一前缀（如 3f2a1b9c）
  <审批 ID>     审批 ID，同样支持唯一前缀
  --status      按状态过滤，逗号分隔：queued,running,waiting_process,verifying,blocked,...
  --session     按会话 ID 过滤
  --limit       列表条数，默认 20
  --json        输出原始 JSON，方便脚本处理
  --all         查看全部审批（默认只看待决定）
  --no-resume   只记录决定，不立即唤醒任务

说明:
  · CLI 每次提交都会产生持久任务；task list 只读，不需要 API Key。
  · task resume / approve / reject 会真正调用模型，需要 API_KEY
    （加 --no-resume 只落库，不需要）。
  · 状态含义：
      running          正在执行（持有租约）
      waiting_process  等待后台进程结束（不持有租约，会自动唤醒）
      waiting_user     等待审批或回答（不持有租约，决定后自动唤醒）      verifying        验证检查执行中
      blocked          无法证明可安全恢复，需要人工确认
${deps.dbPath ? `\n任务库: ${deps.dbPath}\n` : ''}`);
    return;
  }

  switch (subcommand) {
    case 'list':
      await taskListCommand(args.slice(1), deps);
      return;
    case 'status':
      await taskStatusCommand(args.slice(1), deps);
      return;
    case 'resume':
      await taskResumeCommand(args.slice(1), deps);
      return;
    case 'cancel':
      await taskCancelCommand(args.slice(1), deps);
      return;
    case 'approvals':
      await taskApprovalsCommand(args.slice(1), deps);
      return;
    case 'approve':
      await decideApprovalCommand(args.slice(1), deps, 'allowed');
      return;
    case 'reject':
      await decideApprovalCommand(args.slice(1), deps, 'denied');
      return;
    case 'answer':
      await taskAnswerCommand(args.slice(1), deps);
      return;
    default:
      console.error(`错误: 未知子命令 "${subcommand}"`);
      console.log('运行 "pnpm cli task help" 查看可用命令');
      process.exitCode = 1;
  }
}
