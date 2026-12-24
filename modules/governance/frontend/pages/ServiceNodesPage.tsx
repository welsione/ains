import { useCallback, useEffect, useState } from 'react';
import { apiServiceNodes } from '../api';
import type { ServiceNodeView, ServiceNodesResponse, ServiceStatus } from '../api';

const STATUS_COPY: Record<ServiceStatus, string> = {
  ONLINE: '运行中',
  PARTIAL: '部分运行',
  OFFLINE: '等待连接',
};

const STATUS_CLASS: Record<ServiceStatus, string> = {
  ONLINE: 'state-completed',
  PARTIAL: 'state-running',
  OFFLINE: 'state-cancelled',
};

function displayTime(value: string | null): string {
  if (!value) return '尚未收到心跳';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '尚未收到心跳';
  return `最近心跳 ${new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date)}`;
}

function NodeCard({ node }: { node: ServiceNodeView }) {
  return (
    <section className="panel service-node-card" data-testid="service-node-card">
      <div className="card-heading">
        <div>
          <h3>{node.title}</h3>
          <p className="muted">{node.description}</p>
        </div>
        <span
          className={`state ${STATUS_CLASS[node.status]}`}
          data-testid="service-node-status"
        >
          {STATUS_COPY[node.status]}
        </span>
      </div>
      <div className="task-meta">
        提供 {node.capabilityCount} 项能力 · {node.workerCount > 0 ? `${node.workerCount} 个工作进程在线` : '等待工作进程连接'}
        {node.activeTasks > 0 ? ` · 正在处理 ${node.activeTasks} 个任务` : ' · 当前没有处理中的任务'} · {displayTime(node.lastSeenAt)}
      </div>

      <div className="task-list service-capability-list">
        {node.capabilities.map((capability) => (
          <div className="task-item" key={capability.ref} data-testid="service-capability-item">
            <div className="task-head">
              <strong>{capability.title}</strong>
              <span className={`state ${capability.online ? 'state-completed' : 'state-cancelled'}`}>
                {capability.online ? '可调度' : '等待连接'}
              </span>
            </div>
            <p className="muted">{capability.description}</p>
            <div className="task-meta">
              接收 {capability.inputFieldCount} 个输入字段 · 产生 {capability.outputFieldCount} 个结果字段 · 第 {capability.version} 版
            </div>
            <details>
              <summary>技术详情</summary>
              <div className="task-meta">
                能力标识 <code>{capability.ref}</code> · 所属服务 <code>{node.serviceId}</code> · 实现{' '}
                <code>{capability.runtime.implementationVersion}</code> · 配置{' '}
                <code>{capability.runtime.configVersion}</code>
                {capability.runtime.modelVersion ? ` · 模型 ${capability.runtime.modelVersion}` : ''}
              </div>
              <div className="task-meta">
                权限 {capability.permissions.join(', ') || '—'} · 幂等 {capability.effects.idempotency}
              </div>
            </details>
          </div>
        ))}
      </div>
    </section>
  );
}

export function ServiceNodesPage() {
  const [data, setData] = useState<ServiceNodesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiServiceNodes());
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
    <div className="extension-page service-nodes-page" data-testid="service-nodes-page">
      <div className="extension-toolbar">
        <div>
          <h2>服务节点</h2>
          <p className="muted">查看在线服务及它们提供的能力。</p>
        </div>
        <div className="toolbar-actions">
          <button type="button" className="btn" onClick={() => void load()}>
            刷新状态
          </button>
        </div>
      </div>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {!data && !error && <div className="loading-box">正在读取服务状态…</div>}

      {data && (
        <>
          <div className="summary-grid">
            <div className="summary-card">
              <span>服务节点</span>
              <strong>{data.summary.total}</strong>
            </div>
            <div className="summary-card">
              <span>运行中</span>
              <strong>
                {data.summary.online}
                {data.summary.partial > 0 ? `（${data.summary.partial} 个部分运行）` : ''}
              </strong>
            </div>
            <div className="summary-card">
              <span>等待连接</span>
              <strong>{data.summary.offline}</strong>
            </div>
            <div className="summary-card">
              <span>正在处理任务</span>
              <strong>{data.summary.activeTasks}</strong>
            </div>
          </div>

          {data.items.length === 0 ? (
            <div className="empty-state">还没有注册的服务节点。</div>
          ) : (
            data.items.map((node) => <NodeCard key={node.serviceId} node={node} />)
          )}
        </>
      )}
    </div>
  );
}
