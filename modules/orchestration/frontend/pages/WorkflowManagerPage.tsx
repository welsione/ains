import { useCallback, useEffect, useState } from 'react';
import {
  apiWorkflows,
  type ServiceStatus,
  type WorkflowManagementItem,
  type WorkflowManagementResponse,
} from '../api';

const SERVICE_STATUS_COPY: Record<ServiceStatus, string> = {
  ONLINE: '服务在线',
  PARTIAL: '部分能力在线',
  OFFLINE: '等待连接',
};

function WorkflowCard({ workflow }: { workflow: WorkflowManagementItem }) {
  const { instances } = workflow;
  return (
    <section className="panel workflow-card" data-testid="workflow-card">
      <div className="card-heading">
        <div>
          <h3>{workflow.title}</h3>
          <p className="muted">
            第 {workflow.version} 版 · {workflow.lifecycle === 'CURRENT' ? '当前启用' : '历史兼容'}
          </p>
        </div>
        <span
          className={`state ${workflow.lifecycle === 'CURRENT' ? 'state-completed' : 'state-cancelled'}`}
          data-testid="workflow-lifecycle"
        >
          {workflow.lifecycle === 'CURRENT' ? '启用中' : '历史兼容'}
        </span>
      </div>

      <div className="muted">流程涉及的服务</div>
      <div className="workflow-chain">
        {workflow.steps.map((step, index) => (
          <div className="workflow-chain-item" key={step.id}>
            <div className="step-chip">
              <span className="step-index">{index + 1}</span>
              <div>
                <strong>{step.serviceTitle}</strong>
                <small>{step.capabilityTitle ?? step.title}</small>
                <small className={step.serviceStatus === 'ONLINE' ? 'service-online' : 'service-offline'}>
                  {SERVICE_STATUS_COPY[step.serviceStatus]}
                </small>
                {step.capabilityRef && (
                  <button
                    type="button"
                    className="btn btn-small"
                    data-testid={`workflow-step-ops-${step.id}`}
                    onClick={() => {
                      try {
                        window.sessionStorage.setItem('ains.operation.ref', step.capabilityRef as string);
                      } catch {
                        // ignore storage errors
                      }
                      window.location.hash = 'page:governance:operations';
                    }}
                  >
                    查看运行状态
                  </button>
                )}
              </div>
            </div>
            {index < workflow.steps.length - 1 && (
              <span className="chain-arrow" aria-hidden="true">
                →
              </span>
            )}
          </div>
        ))}
      </div>

      <div className="workflow-status-line" data-testid="workflow-instance-status">
        实例状态：进行中 {instances.running} · 已完成 {instances.completed} · 需要处理 {instances.failed}
        {instances.cancelled > 0 ? ` · 已取消 ${instances.cancelled}` : ''} · 共 {instances.total} 次
      </div>

      <details>
        <summary>技术详情</summary>
        <div className="task-meta">
          流程标识 <code>{workflow.ref}</code> · 输入契约 <code>{workflow.inputSchema}</code> · 涉及{' '}
          {workflow.services.length} 个服务
        </div>
        <div className="task-list">
          {workflow.steps.map((step) => (
            <div className="task-item" key={step.id}>
              <div className="task-head">
                <strong>
                  {step.id} · {step.serviceTitle}
                </strong>
                <span>{SERVICE_STATUS_COPY[step.serviceStatus]}</span>
              </div>
              <div className="task-meta">
                能力 {step.capabilityRef ?? step.taskType} · 超时 {step.timeoutMs ?? '默认'} ms · 最多尝试{' '}
                {step.retry?.maxAttempts ?? 1} 次 · 下一步 {step.next ?? '结束'}
              </div>
            </div>
          ))}
        </div>
      </details>
    </section>
  );
}

export function WorkflowManagerPage() {
  const [data, setData] = useState<WorkflowManagementResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiWorkflows());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  return (
    <div className="extension-page workflow-manager-page" data-testid="workflow-manager-page">
      <div className="extension-toolbar">
        <div>
          <h2>流程管理</h2>
          <p className="muted">查看流程版本、涉及的服务和运行情况。</p>
        </div>
        <div className="toolbar-actions">
          <button type="button" className="btn" onClick={() => void load()}>
            刷新流程
          </button>
        </div>
      </div>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {!data && !error && <div className="loading-box">正在读取流程状态…</div>}

      {data && (
        <>
          <div className="summary-grid">
            <div className="summary-card">
              <span>流程版本</span>
              <strong>{data.summary.workflowCount}</strong>
            </div>
            <div className="summary-card">
              <span>当前启用</span>
              <strong>{data.summary.currentVersions}</strong>
            </div>
            <div className="summary-card">
              <span>运行中的实例</span>
              <strong>{data.summary.running}</strong>
            </div>
            <div className="summary-card">
              <span>已完成 / 需要处理</span>
              <strong>
                {data.summary.completed} / {data.summary.failed}
              </strong>
            </div>
          </div>

          {data.items.length === 0 ? (
            <div className="empty-state">还没有已发布的流程。</div>
          ) : (
            data.items.map((workflow) => <WorkflowCard key={workflow.ref} workflow={workflow} />)
          )}
        </>
      )}
    </div>
  );
}
