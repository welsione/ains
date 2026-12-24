import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ExtensionHostApi } from '../../../../../../foundation/runtime/web/extensions.js';
import type { ProcessDetail, ProcessSummary, TaskView, WorkflowStepView } from '../api';

interface Props {
  host: ExtensionHostApi;
}

const STATE_COPY: Record<ProcessSummary['state'], string> = {
  RUNNING: '进行中',
  COMPLETED: '已完成',
  FAILED: '需要处理',
  CANCELLED: '已取消',
};

const STEP_COPY: Record<string, string> = {
  fetch: '抓取内容',
  analyze: '分析内容',
  save: '保存结果',
  scrape: '抓取内容',
  persist: '保存结果',
};

function newBusinessKey(orderId: string): string {
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `${orderId || 'order'}/${suffix}`;
}

function stepName(step: WorkflowStepView): string {
  if (STEP_COPY[step.id]) return STEP_COPY[step.id];
  return (step.title ?? step.id).replace(/^[A-Z]\s*·\s*/, '');
}

function friendlyTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function friendlyError(code: string | null | undefined): string {
  switch (code) {
    case 'ANALYSIS_REJECTED':
      return '内容未通过分析规则，本次分析已停止。';
    case 'SOURCE_UNAVAILABLE':
    case 'TASK_TIMEOUT':
    case 'ANALYSIS_TEMPORARY':
      return '外部服务暂时不可用，可以稍后重新分析。';
    case 'RESOURCE_QUOTA_EXCEEDED':
      return '当前分析额度已用完，请稍后再试。';
    case 'CONTRACT_VIOLATION':
      return '返回结果不符合约定，已停止后续处理。';
    case 'CANCELLED':
      return '本次分析已取消。';
    default:
      return '本次分析未能完成，可以重新发起。';
  }
}

function taskStateCopy(task: TaskView): string {
  switch (task.state) {
    case 'SUCCEEDED':
      return '已完成';
    case 'FAILED':
      return '失败';
    case 'TIMED_OUT':
      return '等待超时';
    case 'LEASED':
      return '处理中';
    case 'QUEUED':
      return '排队中';
    case 'CANCELLED':
      return '已取消';
    default:
      return task.state;
  }
}

function taskStateClass(state: string): string {
  if (state === 'COMPLETED' || state === 'SUCCEEDED') return 'state-completed';
  if (state === 'FAILED' || state === 'TIMED_OUT') return 'state-failed';
  if (state === 'CANCELLED') return 'state-cancelled';
  return 'state-running';
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function eventLabel(type: string): string {
  const labels: Record<string, string> = {
    'process.started': '任务开始',
    'process.completed': '任务完成',
    'process.failed': '任务失败',
    'process.cancelled': '任务取消',
    'task.queued': '进入队列',
    'task.leased': '开始处理',
    'task.succeeded': '步骤完成',
    'task.failed': '步骤失败',
    'task.timed_out': '处理超时',
    'task.retry_scheduled': '安排重试',
  };
  return labels[type] ?? '处理记录';
}

function analysisFromTasks(tasks: TaskView[]): { summary: string; score: number } | null {
  const candidates = tasks
    .filter(
      (task) =>
        task.state === 'SUCCEEDED' &&
        (task.stepId === 'analyze' || task.capabilityKey === 'agent.analyze') &&
        task.output &&
        typeof task.output === 'object',
    )
    .reverse();
  for (const task of candidates) {
    const output = task.output as { summary?: unknown; score?: unknown };
    if (typeof output.score === 'number') {
      return {
        summary: typeof output.summary === 'string' ? output.summary : '',
        score: output.score,
      };
    }
  }
  return null;
}

function stepStatus(step: WorkflowStepView, detail: ProcessDetail): string {
  const tasks = detail.tasks.filter((task) => task.stepId === step.id);
  if (tasks.some((task) => task.state === 'SUCCEEDED')) return 'done';
  if (
    detail.process.state === 'RUNNING' &&
    tasks.some((task) => task.state === 'LEASED' || task.state === 'QUEUED')
  ) {
    return 'active';
  }
  if (tasks.some((task) => task.state === 'FAILED' || task.state === 'TIMED_OUT')) return 'failed';
  if (detail.process.currentStep === step.id) {
    return detail.process.state === 'RUNNING' ? 'active' : 'failed';
  }
  return 'waiting';
}

export function ProcessTimeline({ host }: Props) {
  const [processes, setProcesses] = useState<ProcessSummary[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<ProcessDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [rerunning, setRerunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  const loadList = useCallback(async () => {
    try {
      const result = await host.get<{ items: ProcessSummary[]; total: number }>('/api/processes');
      setProcesses(result.items);
      setSelectedId((previous) => {
        if (previous && result.items.some((item) => item.processId === previous)) return previous;
        return result.items[0]?.processId ?? '';
      });
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [host]);

  const loadDetail = useCallback(
    async (processId: string) => {
      if (!processId) {
        setDetail(null);
        return;
      }
      try {
        const result = await host.get<ProcessDetail>(
          `/api/processes/${encodeURIComponent(processId)}`,
        );
        if (selectedIdRef.current !== processId) return;
        setDetail(result);
        setError(null);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [host],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void loadList();
      if (selectedIdRef.current) void loadDetail(selectedIdRef.current);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [autoRefresh, loadList, loadDetail]);

  const orderedSteps = useMemo(() => detail?.workflow.definition.steps ?? [], [detail]);
  const analysis = useMemo(() => (detail ? analysisFromTasks(detail.tasks) : null), [detail]);
  const orderLabel = detail?.process.orderId ?? detail?.process.businessKey ?? '订单';
  const currentStep = orderedSteps.find((step) => step.id === detail?.process.currentStep);

  const rerun = async () => {
    if (!detail || rerunning) return;
    setRerunning(true);
    setNotice(null);
    try {
      const input = detail.process.input;
      const orderId = typeof input.orderId === 'string' ? input.orderId : 'order';
      const created = await host.post<{ processId: string }>('/api/processes', {
        workflowId: detail.process.workflowId,
        version: detail.process.workflowVersion,
        businessKey: newBusinessKey(orderId),
        input,
      });
      setSelectedId(created.processId);
      setNotice('已开始新的分析');
      await loadList();
      await loadDetail(created.processId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRerunning(false);
    }
  };

  const outcomeCopy = detail
    ? detail.process.state === 'COMPLETED'
      ? '分析已完成，结果已保存。'
      : detail.process.state === 'RUNNING'
        ? currentStep
          ? `正在${stepName(currentStep)}，请稍候。`
          : '正在处理中，请稍候。'
        : detail.process.state === 'FAILED'
          ? friendlyError(detail.process.errorCode)
          : '本次分析已取消。'
    : '';

  const receipt =
    detail?.process.output && typeof detail.process.output === 'object'
      ? (detail.process.output as { recordId?: unknown; persistedAt?: unknown })
      : null;

  return (
    <div className="extension-page timeline-page" data-testid="timeline-page">
      <div className="extension-toolbar">
        <div>
          <h2>任务详情</h2>
          <p className="muted">查看一次分析的结果、进度和保存记录。</p>
        </div>
        <div className="toolbar-actions">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(event) => setAutoRefresh(event.target.checked)}
            />
            自动刷新
          </label>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void loadList();
              if (selectedIdRef.current) void loadDetail(selectedIdRef.current);
            }}
          >
            刷新
          </button>
        </div>
      </div>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {processes.length === 0 ? (
        <div className="empty-state">
          <p>还没有分析任务。先在订单分析页提交一个订单。</p>
          <a className="btn" href="#analyses">
            去发起分析
          </a>
        </div>
      ) : (
        <>
          <div className="extension-controls">
            <label htmlFor="process-select">当前订单</label>
            <select
              id="process-select"
              value={selectedId}
              onChange={(event) => setSelectedId(event.target.value)}
            >
              {processes.map((process) => (
                <option key={process.processId} value={process.processId}>
                  {process.orderId ?? process.businessKey} · {STATE_COPY[process.state]} ·{' '}
                  {process.updatedLabel ?? ''}
                </option>
              ))}
            </select>
          </div>

          {notice && (
            <div className="inline-notice" role="status">
              {notice}
            </div>
          )}

          {detail && (
            <>
              <section className={`panel outcome-card outcome-${detail.process.state.toLowerCase()}`}>
                <div className="outcome-copy">
                  <span className="muted">订单 {orderLabel}</span>
                  <h3>{outcomeCopy}</h3>
                  {analysis?.summary && detail.process.state === 'COMPLETED' && (
                    <p className="outcome-summary">{analysis.summary}</p>
                  )}
                  <p className="muted">更新时间 {friendlyTime(detail.process.updatedAt)}</p>
                </div>
                {analysis && detail.process.state === 'COMPLETED' && (
                  <div className="score-block" aria-label={`内容评分 ${analysis.score} 分，满分 100 分`}>
                    <span>内容评分</span>
                    <strong>{analysis.score}</strong>
                    <small>满分 100</small>
                  </div>
                )}
                <div className="toolbar-actions">
                  <button
                    type="button"
                    className="btn"
                    data-testid="rerun-button"
                    disabled={rerunning}
                    onClick={() => void rerun()}
                  >
                    {rerunning ? '正在提交…' : '重新分析'}
                  </button>
                </div>
              </section>

              <div className="two-column">
                <section className="panel">
                  <h3>分析进度</h3>
                  <div className="step-row">
                    {orderedSteps.map((step, index) => {
                      const status = stepStatus(step, detail);
                      const copy =
                        status === 'done'
                          ? '已完成'
                          : status === 'failed'
                            ? detail.process.state === 'RUNNING'
                              ? '等待重试'
                              : '未完成'
                            : status === 'active'
                              ? '进行中'
                              : '等待中';
                      const stateClass =
                        status === 'done'
                          ? 'step-done'
                          : status === 'failed'
                            ? 'step-failed'
                            : status === 'active'
                              ? 'step-active'
                              : '';
                      return (
                        <div key={step.id} className={`step-chip ${stateClass}`}>
                          <span className="step-index">{status === 'done' ? '✓' : index + 1}</span>
                          <div>
                            <strong>{stepName(step)}</strong>
                            <small>{copy}</small>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>

                <section className="panel">
                  <h3>执行记录</h3>
                  {detail.tasks.length === 0 ? (
                    <div className="muted">还没有开始执行。</div>
                  ) : (
                    <div className="task-list">
                      {detail.tasks.map((task) => {
                        const step = orderedSteps.find((item) => item.id === task.stepId);
                        return (
                          <div key={task.taskId} className="task-item">
                            <div className="task-head">
                              <strong>{step ? stepName(step) : task.stepId}</strong>
                              <span className={`state ${taskStateClass(task.state)}`}>
                                {taskStateCopy(task)}
                              </span>
                            </div>
                            <div className="task-meta">
                              {task.attempt > 1 ? `第 ${task.attempt} 次尝试 · ` : ''}
                              {friendlyTime(task.updatedAt)}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>

              <details className="panel" data-testid="technical-details">
                <summary>技术详情（版本、输入输出与处理记录）</summary>
                <div>
                  <div className="summary-grid">
                    <div className="summary-card">
                      <span>任务编号</span>
                      <strong title={detail.process.processId}>{detail.process.processId}</strong>
                    </div>
                    <div className="summary-card">
                      <span>流程版本</span>
                      <strong>
                        {detail.process.workflowId} · 第 {detail.process.workflowVersion} 版
                      </strong>
                    </div>
                    <div className="summary-card">
                      <span>内部业务键</span>
                      <strong title={detail.process.businessKey}>{detail.process.businessKey}</strong>
                    </div>
                    <div className="summary-card">
                      <span>定义摘要</span>
                      <strong title={detail.process.resolved?.definitionDigest}>
                        {detail.process.resolved?.definitionDigest?.slice(0, 16) ?? '—'}
                      </strong>
                    </div>
                  </div>

                  {detail.process.resolved && (
                    <div className="step-row" data-testid="version-pins">
                      {detail.process.resolved.capabilities.map((pin) => (
                        <div key={pin.stepId} className="step-chip">
                          <div>
                            <strong>{pin.ref}</strong>
                            <small>契约 {pin.contractDigest.slice(0, 12)}</small>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {typeof receipt?.recordId === 'string' && (
                    <div className="summary-grid" data-testid="process-receipt">
                      <div className="summary-card">
                        <span>recordId</span>
                        <strong>{receipt.recordId}</strong>
                      </div>
                      <div className="summary-card">
                        <span>persistedAt</span>
                        <strong>{String(receipt.persistedAt ?? '—')}</strong>
                      </div>
                    </div>
                  )}

                  <h3>任务输入、输出与版本</h3>
                  <div className="task-list">
                    {detail.tasks.map((task) => (
                      <div key={task.taskId} className="task-item">
                        <div className="task-head">
                          <strong>
                            {task.stepId} · {task.capabilityKey ?? task.taskType} · 第 {task.attempt} 次
                          </strong>
                          <span>{taskStateCopy(task)}</span>
                        </div>
                        <div className="task-meta">
                          {task.operationId ? `operationId ${task.operationId}` : `taskId ${task.taskId}`}
                          {' · '}worker {task.workerId ?? '—'}
                        </div>
                        {task.execution && (
                          <div className="task-meta">
                            实现 {task.execution.implementationVersion} · 配置 {task.execution.configVersion}
                            {task.execution.modelVersion ? ` · 模型 ${task.execution.modelVersion}` : ''}
                            {task.execution.promptVersion ? ` · 提示词 ${task.execution.promptVersion}` : ''}
                            {task.usage?.modelTokens !== undefined
                              ? ` · 用量 ${task.usage.modelTokens} tokens`
                              : ''}
                          </div>
                        )}
                        {task.error && (
                          <div className="error-box small">
                            {task.error.code}：{task.error.message}
                          </div>
                        )}
                        <details>
                          <summary>输入数据</summary>
                          <pre>{pretty(task.input)}</pre>
                        </details>
                        {task.output !== null && task.output !== undefined && (
                          <details>
                            <summary>输出数据</summary>
                            <pre>{pretty(task.output)}</pre>
                          </details>
                        )}
                      </div>
                    ))}
                  </div>

                  <h3>处理记录</h3>
                  <ol className="timeline">
                    {detail.events.map((event) => (
                      <li key={event.id}>
                        <span className="timeline-dot" />
                        <div>
                          <div className="timeline-title">
                            {eventLabel(event.type)} <code>{event.type}</code>
                          </div>
                          <div className="task-meta">
                            {friendlyTime(event.occurredAt)} · schema v{event.schemaVersion}
                          </div>
                          <details>
                            <summary>原始记录</summary>
                            <pre>{pretty(event.payload)}</pre>
                          </details>
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              </details>
            </>
          )}
        </>
      )}
    </div>
  );
}
