/**
 * 长任务面板 + 审批 UI（P3-E）
 *
 * 数据来自桌面端主进程的 TaskStore：
 * - 任务列表（状态 / 尝试 / 更新时间）
 * - 详情（事件时间线 / 后台进程 / 验证证据 / 审批）
 * - 操作（批准、拒绝、恢复、取消）
 *
 * 每 2 秒轮询一次：任务状态由后台编排器推进，界面只做展示与决策。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentClient, TaskActionResult, TaskDetail } from './api-client';
import type {
  TaskApprovalRecord,
  TaskProcessRecord,
  TaskRecord,
  TaskVerificationRecord,
} from '@plain-agent/domain';

interface TasksModalProps {
  client: AgentClient;
  onClose: () => void;
}

const STATUS_ICON: Record<string, string> = {
  queued: '⏳',
  running: '▶️',
  waiting_child: '👶',
  waiting_process: '🔧',
  waiting_user: '🙋',
  blocked: '🚫',
  verifying: '🔍',
  paused: '⏸️',
  completed: '✅',
  failed: '❌',
  cancelled: '⛔',
};

const PROCESS_ICON: Record<string, string> = {
  starting: '◻️',
  running: '▶️',
  completed: '✅',
  failed: '❌',
  cancelled: '⛔',
  unknown: '❓',
};

function relativeTime(ts?: number): string {
  if (!ts) return '-';
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function formatTime(ts?: number): string {
  if (!ts) return '-';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function truncate(text: string, width: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length <= width ? single : `${single.slice(0, width - 1)}…`;
}

function parseArgs(argsJson?: string): string {
  if (!argsJson) return '';
  try {
    const parsed = JSON.parse(argsJson) as Record<string, unknown>;
    return Object.entries(parsed)
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join(' ');
  } catch {
    return argsJson;
  }
}

interface QuestionItem {
  question: string;
  header?: string;
  options?: string[];
  multiSelect?: boolean;
}

/** 审批里的 questions 载荷（ask_question 落库时为数组；兼容单个对象） */
function parseQuestions(questionsJson?: string): QuestionItem[] {
  if (!questionsJson) return [];
  try {
    const parsed = JSON.parse(questionsJson) as QuestionItem | QuestionItem[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function statusLabel(status: string): string {
  return `${STATUS_ICON[status] ?? '·'} ${status}`;
}

export function TasksModal({ client, onClose }: TasksModalProps) {
  const supported = typeof client.listTasks === 'function';
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [approvals, setApprovals] = useState<TaskApprovalRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string>('');
  const [error, setError] = useState<string>('');
  /** ask_question 类审批的输入（approvalId -> 各问题的答案） */
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const selectedRef = useRef<string | null>(null);

  selectedRef.current = selectedId;

  const refresh = useCallback(async () => {
    if (!supported) return;
    try {
      const [list, pending] = await Promise.all([
        client.listTasks!(50),
        client.listPendingApprovals?.() ?? Promise.resolve([]),
      ]);
      setTasks(list);
      setApprovals(pending);
      setError('');
      const current = selectedRef.current;
      if (current && typeof client.getTaskDetail === 'function') {
        setDetail(await client.getTaskDetail(current));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client, supported]);

  useEffect(() => {
    if (!supported) return;
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 2_000);
    return () => clearInterval(timer);
  }, [refresh, supported]);

  const selectTask = async (taskId: string) => {
    setSelectedId(taskId);
    setMessage('');
    if (typeof client.getTaskDetail !== 'function') return;
    try {
      setDetail(await client.getTaskDetail(taskId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const decide = async (
    approval: TaskApprovalRecord,
    status: 'allowed' | 'denied',
    answer?: string[],
  ) => {
    if (typeof client.decideApproval !== 'function') return;
    setBusy(approval.id);
    setMessage('');
    try {
      const result: TaskActionResult = await client.decideApproval(approval.id, status, answer);
      const action = approval.kind === 'question'
        ? (status === 'allowed' ? '已提交回答' : '已拒绝回答')
        : (status === 'allowed' ? '已批准' : '已拒绝');
      setMessage(result.ok
        ? `${action}：${approval.tool ?? approval.kind}（任务会继续执行）`
        : `未生效：${result.message ?? '未知原因'}`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const act = async (taskId: string, action: 'resume' | 'cancel') => {
    setBusy(taskId);
    setMessage('');
    try {
      if (action === 'resume') {
        const result = await client.resumeTask?.(taskId);
        setMessage(result?.ok ? '已触发恢复，稍后刷新状态' : `未恢复：${result?.message ?? '未知原因'}`);
      } else {
        const ok = await client.cancelTask?.(taskId);
        setMessage(ok ? '已取消' : '未取消（可能已是终态）');
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const pendingForSelected = detail
    ? detail.approvals.filter(record => record.status === 'pending')
    : [];

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal tasks-modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 1080, width: '92vw' }}>
        <div className="modal-header">
          <h2>长任务</h2>
          <button className="modal-close" onClick={onClose}>×</button>
        </div>

        {!supported && (
          <div className="modal-body">
            <p>当前客户端不支持任务面板（仅桌面端提供）。</p>
          </div>
        )}

        {supported && (
          <div className="modal-body" style={{ display: 'grid', gridTemplateColumns: '340px 1fr', gap: 16, minHeight: 420 }}>
            {/* 左侧：任务列表 */}
            <div style={{ borderRight: '1px solid var(--border, #2a2a2a)', paddingRight: 12, overflowY: 'auto', maxHeight: '64vh' }}>
              <div className="tasks-section-title">
                任务（{tasks.length}）
                {approvals.length > 0 && <span className="tasks-approval-badge">待审批 {approvals.length}</span>}
              </div>
              {tasks.length === 0 && <p className="tasks-empty">还没有任务。发一条消息就会产生持久任务。</p>}
              {tasks.map(task => {
                const isSelected = task.id === selectedId;
                const taskApprovals = approvals.filter(a => a.taskId === task.id).length;
                return (
                  <button
                    key={task.id}
                    className={`tasks-row${isSelected ? ' selected' : ''}`}
                    onClick={() => void selectTask(task.id)}
                    type="button"
                  >
                    <div className="tasks-row-top">
                      <span className="tasks-status">{statusLabel(task.status)}</span>
                      <span className="tasks-time">{relativeTime(task.updatedAt)}</span>
                    </div>
                    <div className="tasks-prompt">{truncate(task.prompt, 46)}</div>
                    <div className="tasks-row-meta">
                      <span>{task.id.slice(0, 8)}</span>
                      <span>尝试 {task.attempt}/{task.maxAttempts}</span>
                      {taskApprovals > 0 && <span className="tasks-approval-badge">{taskApprovals} 待审批</span>}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* 右侧：详情 */}
            <div style={{ overflowY: 'auto', maxHeight: '64vh' }}>
              {message && <div className="tasks-message">{message}</div>}
              {error && <div className="tasks-error">错误：{error}</div>}
              {!detail && <p className="tasks-empty">选择左侧任务查看详情。</p>}
              {detail && (
                <div>
                  <div className="tasks-detail-head">
                    <h3>{statusLabel(detail.task.status)}</h3>
                    <code title={detail.task.id}>{detail.task.id.slice(0, 12)}</code>
                  </div>
                  <div className="tasks-kv">
                    <span>尝试</span><span>{detail.task.attempt}/{detail.task.maxAttempts}</span>
                    <span>会话</span><span>{detail.task.sessionId.slice(0, 12)}</span>
                    <span>租约</span>
                    <span>
                      {detail.task.leaseOwner
                        ? `${detail.task.leaseOwner}（到期 ${formatTime(detail.task.leaseUntil)}）`
                        : '无'}
                    </span>
                    <span>更新</span><span>{formatTime(detail.task.updatedAt)}</span>
                    {detail.task.error && (<><span>错误</span><span className="tasks-error-text">{detail.task.error}</span></>)}
                  </div>
                  <p className="tasks-prompt-full">{detail.task.prompt}</p>

                  <div className="tasks-actions">
                    {['waiting_user', 'waiting_process', 'blocked', 'queued'].includes(detail.task.status) && (
                      <button
                        className="btn-secondary"
                        disabled={busy === detail.task.id}
                        onClick={() => void act(detail.task.id, 'resume')}
                      >
                        恢复
                      </button>
                    )}
                    {!['completed', 'failed', 'cancelled'].includes(detail.task.status) && (
                      <button
                        className="btn-secondary"
                        disabled={busy === detail.task.id}
                        onClick={() => void act(detail.task.id, 'cancel')}
                      >
                        取消任务
                      </button>
                    )}
                  </div>

                  {pendingForSelected.length > 0 && (
                    <section>
                      <div className="tasks-section-title">待审批（{pendingForSelected.length}）</div>
                      {pendingForSelected.map(approval => {
                        const questions = approval.kind === 'question'
                          ? parseQuestions(approval.questionsJson)
                          : [];
                        const current = answers[approval.id] ?? questions.map(() => '');
                        const setAnswer = (index: number, value: string) => {
                          setAnswers(prev => {
                            const next = [...(prev[approval.id] ?? questions.map(() => ''))];
                            next[index] = value;
                            return { ...prev, [approval.id]: next };
                          });
                        };
                        const canSubmit = questions.length > 0 &&
                          current.slice(0, questions.length).every(value => value.trim().length > 0);

                        return (
                          <div key={approval.id} className="tasks-approval-card">
                            <div className="tasks-approval-head">
                              <strong>{approval.kind === 'question' ? 'Agent 提问' : (approval.tool ?? approval.kind)}</strong>
                              <span className="tasks-time">过期 {formatTime(approval.expiresAt)}</span>
                            </div>

                            {questions.length === 0 && (
                              <code className="tasks-approval-args">{truncate(parseArgs(approval.argsJson), 220)}</code>
                            )}

                            {questions.map((item, index) => (
                              <div key={index} className="tasks-question">
                                <div className="tasks-question-text">{item.question}</div>
                                {item.options && item.options.length > 0 && (
                                  <div className="tasks-question-options">
                                    {item.options.map(option => (
                                      <button
                                        key={option}
                                        type="button"
                                        className={`tasks-option${current[index] === option ? ' selected' : ''}`}
                                        onClick={() => setAnswer(index, option)}
                                      >
                                        {option}
                                      </button>
                                    ))}
                                  </div>
                                )}
                                <input
                                  className="tasks-question-input"
                                  value={current[index] ?? ''}
                                  placeholder="输入回答（或点选上面的选项）"
                                  onChange={event => setAnswer(index, event.target.value)}
                                />
                              </div>
                            ))}

                            <div className="tasks-approval-actions">
                              {questions.length > 0 ? (
                                <>
                                  <button
                                    className="btn-primary"
                                    disabled={busy === approval.id || !canSubmit}
                                    onClick={() => void decide(approval, 'allowed', current.slice(0, questions.length))}
                                  >
                                    提交回答
                                  </button>
                                  <button
                                    className="btn-secondary"
                                    disabled={busy === approval.id}
                                    onClick={() => void decide(approval, 'denied')}
                                  >
                                    拒绝回答
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    className="btn-primary"
                                    disabled={busy === approval.id}
                                    onClick={() => void decide(approval, 'allowed')}
                                  >
                                    批准
                                  </button>
                                  <button
                                    className="btn-secondary"
                                    disabled={busy === approval.id}
                                    onClick={() => void decide(approval, 'denied')}
                                  >
                                    拒绝
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </section>
                  )}

                  <section>
                    <div className="tasks-section-title">后台进程（{detail.processes.length}）</div>
                    {detail.processes.length === 0 && <p className="tasks-empty">无</p>}
                    {detail.processes.map(process => (
                      <div key={process.id} className="tasks-line">
                        <span>{PROCESS_ICON[process.status] ?? '·'} {process.status}</span>
                        <code>{truncate(process.command, 60)}</code>
                        <span className="tasks-time">
                          pid {process.pid ?? '-'} · exit {process.exitCode ?? '-'}
                          {process.consumedAt ? ' · 已回注' : ''}
                        </span>
                      </div>
                    ))}
                  </section>

                  <section>
                    <div className="tasks-section-title">验证（{detail.verifications.length}）</div>
                    {detail.verifications.length === 0 && <p className="tasks-empty">无（策略 off 或未到 verifying）</p>}
                    {detail.verifications.map(verification => (
                      <div key={verification.id} style={{ marginBottom: 8 }}>
                        <div className="tasks-line">
                          <span>{verification.status}</span>
                          <span className="tasks-time">attempt {verification.attempt}</span>
                          {verification.error && <span className="tasks-error-text">{truncate(verification.error, 60)}</span>}
                        </div>
                        {verification.checks.map(check => (
                          <div key={check.index} className="tasks-line tasks-check">
                            <span>{check.status}</span>
                            <code>{check.name}</code>
                            <span className="tasks-time">
                              {check.exitCode === undefined || check.exitCode === null ? '' : `exit ${check.exitCode}`}
                              {check.durationMs === undefined ? '' : ` · ${check.durationMs}ms`}
                            </span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </section>

                  <section>
                    <div className="tasks-section-title">最近事件</div>
                    {detail.events.slice(-12).map(event => (
                      <div key={event.seq} className="tasks-line">
                        <span className="tasks-time">{formatTime(event.createdAt)}</span>
                        <code>{event.type}</code>
                      </div>
                    ))}
                  </section>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
