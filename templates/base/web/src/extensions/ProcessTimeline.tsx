import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ExtensionHostApi } from './registry';
import type { ProcessDetail, ProcessSummary } from '../api';

interface Props {
  host: ExtensionHostApi;
}

function formatTime(value: string): string {
  try {
    return new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return value;
  }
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
    'process.started': '流程启动',
    'process.completed': '流程完成',
    'process.failed': '流程失败',
    'process.cancelled': '流程取消',
    'task.queued': '任务入队',
    'task.leased': 'Worker 领取任务',
    'task.succeeded': '任务成功',
    'task.failed': '任务失败',
    'task.timed_out': '任务超时',
    'task.retry_scheduled': '安排重试',
  };
  return labels[type] ?? type;
}

export function ProcessTimeline({ host }: Props) {
  const [processes, setProcesses] = useState<ProcessSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [detail, setDetail] = useState<ProcessDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);

  const loadList = useCallback(async () => {
    try {
      const result = await host.get<{ items: ProcessSummary[]; total: number }>('/api/processes');
      setProcesses(result.items);
      setSelectedId((current) => {
        if (current && result.items.some((item) => item.processId === current)) return current;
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
      if (selectedId) void loadDetail(selectedId);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, selectedId, loadList, loadDetail]);

  const orderedSteps = useMemo(() => {
    return detail?.workflow.definition.steps ?? [];
  }, [detail]);

  return (
    <div className="extension-page">
      <div className="extension-toolbar">
        <div>
          <h2>流程时间线</h2>
          <p className="muted">
            自定义 React 扩展页，通过 host API 读取平台契约；不在 Amis 模板 DSL 内。
          </p>
        </div>
        <div className="toolbar-actions">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(event) => setAutoRefresh(event.target.checked)}
            />
            自动刷新（1s）
          </label>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void loadList();
              if (selectedId) void loadDetail(selectedId);
            }}
          >
            刷新
          </button>
        </div>
      </div>

      {error && <div className="error-box">{error}</div>}

      <div className="extension-controls">
        <label htmlFor="process-select">选择流程</label>
        <select
          id="process-select"
          value={selectedId}
          onChange={(event) => setSelectedId(event.target.value)}
        >
          {processes.length === 0 && <option value="">暂无流程，请先到模板页发起</option>}
          {processes.map((process) => (
            <option key={process.processId} value={process.processId}>
              {process.businessKey} · {process.workflowId} · {process.state}
            </option>
          ))}
        </select>
      </div>

      {!detail && selectedId === '' && (
        <div className="empty-state">
          还没有流程实例。切到「模板页」发起一个，或使用业务单号以 <code>retry-</code> /{' '}
          <code>agent-fail-</code> 开头来观察重试和失败。
        </div>
      )}

      {detail && (
        <>
          <section className="summary-grid">
            <div className="summary-card">
              <span>业务单号</span>
              <strong>{detail.process.businessKey}</strong>
            </div>
            <div className="summary-card">
              <span>流程状态</span>
              <strong className={`state state-${detail.process.state.toLowerCase()}`}>
                {detail.process.state}
              </strong>
            </div>
            <div className="summary-card">
              <span>流程定义</span>
              <strong>
                {detail.process.workflowId} · v{detail.process.workflowVersion}
              </strong>
            </div>
            <div className="summary-card">
              <span>当前步骤</span>
              <strong>{detail.process.currentStep ?? '—'}</strong>
            </div>
          </section>

          <section className="panel">
            <h3>流程定义快照</h3>
            <div className="step-row">
              {orderedSteps.map((step, index) => {
                const active = detail.process.currentStep === step.id;
                const failed = detail.process.state === 'FAILED' && active;
                const completed =
                  detail.process.state === 'COMPLETED' ||
                  (detail.tasks.some(
                    (task) => task.stepId === step.id && task.state === 'SUCCEEDED',
                  ) &&
                    !active);
                return (
                  <div
                    key={step.id}
                    className={`step-chip ${active ? 'step-active' : ''} ${
                      failed ? 'step-failed' : ''
                    } ${completed ? 'step-done' : ''}`}
                  >
                    <span className="step-index">{index + 1}</span>
                    <div>
                      <strong>{step.title ?? step.id}</strong>
                      <small>{step.task}</small>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <div className="two-column">
            <section className="panel">
              <h3>任务与重试</h3>
              <div className="task-list">
                {detail.tasks.map((task) => (
                  <div key={task.taskId} className="task-item">
                    <div className="task-head">
                      <strong>
                        {task.stepId} · attempt {task.attempt}
                      </strong>
                      <span className={`state state-${task.state.toLowerCase()}`}>
                        {task.state}
                      </span>
                    </div>
                    <div className="task-meta">
                      worker: {task.workerId ?? '—'} · {formatTime(task.updatedAt)}
                    </div>
                    {task.error && (
                      <div className="error-box small">
                        {task.error.code}: {task.error.message}
                      </div>
                    )}
                    {task.output !== null && task.output !== undefined && (
                      <details>
                        <summary>输出（契约校验通过）</summary>
                        <pre>{pretty(task.output)}</pre>
                      </details>
                    )}
                  </div>
                ))}
                {detail.tasks.length === 0 && <div className="muted">暂无任务</div>}
              </div>
            </section>

            <section className="panel">
              <h3>审计时间线</h3>
              <ol className="timeline">
                {detail.events.map((event) => (
                  <li key={event.id}>
                    <span className="timeline-dot" />
                    <div>
                      <div className="timeline-title">
                        {eventLabel(event.type)}{' '}
                        <code>{event.type}</code>
                      </div>
                      <div className="task-meta">{formatTime(event.createdAt)}</div>
                      <details>
                        <summary>payload</summary>
                        <pre>{pretty(event.payload)}</pre>
                      </details>
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
