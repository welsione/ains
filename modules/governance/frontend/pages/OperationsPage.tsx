import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest } from '../../../../foundation/runtime/web/api.js';

interface Counts {
  queuedTasks: number;
  backoffTasks: number;
  leasedTasks: number;
  expiredTasks: number;
  activeTasks: number;
}

interface ServiceItem extends Counts {
  serviceId: string;
  title: string;
  description: string;
  capabilities: Array<Counts & { ref: string; key: string; version: number; title: string; description: string }>;
}

interface ServicesData {
  observedAt: string;
  items: ServiceItem[];
  summary: Counts & { serviceCount: number };
}

interface InstanceItem {
  instanceId: string;
  sessionId: string;
  generation: number;
  state: string;
  online: boolean;
  heartbeatAgeMs: number;
  lastSeenAt: string | null;
  activeLeases: number;
  remainingSlots: number;
  maxConcurrency: number;
  freeSlots: number;
  serviceIds: string[];
  bindings: Array<{
    ref: string;
    serviceId: string | null;
    readiness: string;
    reason: string | null;
    eligible: boolean;
    blockedReasons: string[];
    remainingSlots: number;
  }>;
}

interface InstancesData {
  observedAt: string;
  items: InstanceItem[];
  summary: { total: number; online: number; stale: number; expired: number; closed: number; busy: number };
}

interface CapabilityItem {
  ref: string;
  key: string;
  version: number;
  title: string;
  description: string;
  serviceId: string;
  owner: string;
  status: string;
  lifecycle: string;
  bindable: boolean;
  bindableReason: string | null;
  paused: boolean;
  pauseReasons: Array<{ code: string; targetType: string; targetId: string; reason: string | null }>;
  consumers: Array<{ workflowId: string; version: number; stepId: string; title: string }>;
  eligibility: {
    dispatchable: boolean;
    reason: string | null;
    candidates: number;
    ready: number;
    availableSlots: number;
    excluded: Array<{ reason: string; count: number }>;
  } | null;
  impact?: {
    workflowConsumers: Array<{
      workflowId: string;
      version: number;
      title: string;
      stepId: string;
      runningInstances: number;
    }>;
    futureSteps: Array<{
      processId: string;
      businessKey: string;
      workflowId: string;
      workflowVersion: number;
      stepId: string;
      capabilityRef: string;
      currentStep: string | null;
      processState: string;
    }>;
    activeTasks: { queued: number; leased: number };
    activeLeases: number;
    instances: Array<{ instanceId: string; state: string; services: string[]; activeLeases: number }>;
    retireBlockers: Array<{ code: string; message: string; details?: unknown }>;
    pendingConfirmation: string[];
  };
}

interface AuditEvent {
  eventId: string;
  type: string;
  actor: string;
  targetType: string | null;
  targetId: string | null;
  reason: string | null;
  before: unknown;
  after: unknown;
  traceId: string;
  occurredAt: string;
}

interface PreviewData {
  previewId: string;
  action: string;
  targetType: string;
  targetId: string;
  revision: number;
  expiresAt: string;
  allowed: boolean;
  impact: {
    current: { lifecycle: string | null; paused: boolean; draining: boolean };
    after: { lifecycle: string | null; paused: boolean; draining: boolean };
    affected: {
      services: string[];
      capabilities: string[];
      workflows: Array<{ workflowId: string; version: number; stepId: string; runningInstances: number }>;
      instances: Array<{ instanceId: string; state: string; services: string[]; activeLeases: number }>;
      activeLeases: number;
      queuedTasks: number;
    };
    futureSteps: Array<{ processId: string; businessKey: string; stepId: string }>;
    blockers: Array<{ code: string; message: string }>;
    pendingConfirmation: string[];
  };
  requestId: string;
}

const STATE_COPY: Record<string, string> = {
  STARTING: '启动中',
  ONLINE: '在线',
  STALE: '心跳超时',
  EXPIRED: '会话过期',
  REPLACED: '已被新进程替代',
  CLOSED: '已退出',
};

const REASON_COPY: Record<string, string> = {
  NO_PROVIDER: '暂无可用实例',
  NO_READY_PROVIDER: '有实例，但都未就绪',
  NO_CAPACITY: '执行位已满',
  CAPABILITY_PAUSED: '能力版本已暂停',
  SERVICE_PAUSED: '所属服务已暂停',
  INSTANCE_PAUSED: '实例已暂停',
  DRAINING: '实例正在排空',
  HEARTBEAT_STALE: '实例心跳超时',
  HEARTBEAT_EXPIRED: '实例会话已过期',
  READINESS_UNKNOWN: '实例尚未报告就绪',
  NOT_READY: '依赖异常',
  MODEL_UNAVAILABLE: '模型不可用',
  CONTRACT_MISMATCH: '实现与契约不一致',
  NO_SUPPORTED_BINDING: '没有提供此版本的实例',
  CAPABILITY_DEPRECATED: '版本已弃用',
  CAPABILITY_RETIRED: '版本已退役',
  QUEUE_WAIT_EXCEEDED: '排队超过等待上限',
  TASK_TIMEOUT: '执行超时',
  OUTCOME_UNKNOWN: '外部写入结果待核对',
  USAGE_UNKNOWN: '用量待核对',
};

const EVENT_COPY: Record<string, string> = {
  'policy.changed': '管理策略变更',
  'capability.lifecycle_changed': '版本生命周期变化',
  'change.rejected': '变更被拒绝',
  'session.registered': '实例接入',
  'session.replaced': '实例换代',
  'session.expired': '实例失联',
  'session.recovered': '实例恢复',
  'session.closed': '实例退出',
  'session.access_denied': '访问被拒绝',
  'change.applied': '变更已生效',
};

function reasonLabel(reason: string | null | undefined): string {
  if (!reason) return '原因未知';
  if (REASON_COPY[reason]) return REASON_COPY[reason];
  const known = Object.keys(REASON_COPY).find((key) => reason.startsWith(key));
  return known ? `${REASON_COPY[known]}（${reason}）` : reason;
}

function lifecycleLabel(lifecycle: string | null | undefined): string {
  if (lifecycle === 'DEPRECATED') return '已弃用';
  if (lifecycle === 'RETIRED') return '已退役';
  if (lifecycle === 'ACTIVE') return '已发布';
  return '未知';
}

function actionLabel(action: string): string {
  return {
    pause: '暂停能力版本',
    resume: '恢复能力版本',
    drain: '排空实例',
    undrain: '取消排空',
    deprecate: '弃用版本',
    retire: '退役版本',
  }[action] ?? action;
}

function displayTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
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

function errorText(error: unknown): string {
  const code = (error as { code?: string }).code;
  const message = error instanceof Error ? error.message : String(error);
  return code ? `${code}：${message}` : message;
}

function initialSelectedRef(): string {
  try {
    const stored = window.sessionStorage.getItem('ains.operation.ref');
    if (stored) {
      window.sessionStorage.removeItem('ains.operation.ref');
      return stored;
    }
  } catch {
    // sessionStorage may be unavailable
  }
  return 'agent.analyze@1';
}


const OPS_CSS = `
.operations-page { min-width: 0; overflow-wrap: anywhere; }
.ops-toolbar { align-items: flex-end; gap: 16px; flex-wrap: wrap; }
.ops-toolbar-actions { display: flex; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
.ops-auth { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; max-width: 100%; }
.ops-auth input { border: 1px solid var(--border); background: var(--panel); color: var(--text); border-radius: 8px; padding: 8px 10px; font: inherit; min-height: 38px; width: 220px; max-width: 100%; min-width: 0; box-sizing: border-box; }
.ops-observation { color: var(--muted); font-size: 13px; margin: 10px 0; }
.notice-box, .success-box { border-radius: 10px; padding: 12px 14px; margin: 10px 0; font-size: 14px; border: 1px solid var(--border); background: var(--panel); }
.notice-box { border-color: #d9c98a; background: #fff9e6; }
.success-box { border-color: #9fd2b5; background: #edf9f2; }
.ops-layout { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr); gap: 18px; align-items: start; }
.ops-service, .ops-instance, .ops-audit-list > li, .ops-preview { border: 1px solid var(--border); border-radius: 12px; padding: 14px; margin-bottom: 12px; background: var(--panel); min-width: 0; }
.ops-service-head { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; flex-wrap: wrap; }
.ops-service-head p { margin: 4px 0 0; }
.ops-capability-list { display: grid; gap: 8px; margin-top: 12px; }
.ops-capability { display: flex; justify-content: space-between; align-items: center; gap: 12px; width: 100%; text-align: left; border: 1px solid var(--border); background: var(--bg); border-radius: 10px; padding: 10px 12px; cursor: pointer; color: var(--text); font: inherit; flex-wrap: wrap; }
.ops-capability.active { border-color: var(--accent); box-shadow: 0 0 0 2px rgb(37 99 235 / 12%); }
.ops-capability-title { display: grid; gap: 2px; font-weight: 600; min-width: 0; }
.ops-capability-title small { color: var(--muted); font-weight: 400; }
.ops-capability-meta { color: var(--muted); font-size: 13px; }
.ops-badges { display: flex; gap: 8px; flex-wrap: wrap; }
.ops-eligibility { border-radius: 10px; padding: 12px 14px; background: var(--bg); border: 1px solid var(--border); margin: 12px 0; }
.ops-impact h4 { margin: 14px 0 6px; }
.ops-impact .plain-list li { display: grid; gap: 2px; padding: 6px 0; border-bottom: 1px dashed var(--border); }
.ops-impact .plain-list li:last-child { border-bottom: none; }
.ops-impact small { color: var(--muted); overflow-wrap: anywhere; }
.ops-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.ops-preview-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 18px; }
.ops-preview-grid h4 { margin: 0 0 8px; }
.ops-preview-grid textarea { width: 100%; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; font: inherit; resize: vertical; min-height: 76px; box-sizing: border-box; }
.ops-preview-grid label { display: grid; gap: 6px; margin-bottom: 10px; }
.ops-preview-grid pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.ops-instance-list { display: grid; gap: 4px; }
.ops-instance { padding: 12px; }
.ops-audit-list { list-style: none; margin: 0; padding: 0; }
.ops-audit-head { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.ops-audit-list pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }
.catalog-detail-actions { margin: 8px 0 12px; display: flex; gap: 8px; flex-wrap: wrap; }
.btn-small { padding: 5px 9px; font-size: 12px; margin-top: 4px; }
@media (max-width: 900px) {
  .ops-layout, .ops-preview-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 640px) {
  .ops-toolbar, .ops-toolbar-actions { width: 100%; }
  .ops-toolbar-actions { justify-content: space-between; }
  .ops-auth { width: 100%; }
  .ops-auth input { width: 100%; flex: 1 1 160px; }
  .ops-capability { align-items: flex-start; }
  .ops-service-head { flex-direction: column; }
}
`;

/**
 * Read-mostly operations view: business impact first (blocked orders, service
 * consequences), technical identifiers inside collapsed details, and all
 * destructive actions behind an explicit preview with revision binding.
 */
const OPERATOR_TOKEN_STORAGE_KEY = 'ains.operatorToken';

function readStoredOperatorToken(): string {
  if (typeof window === 'undefined') return '';
  try {
    return (window.sessionStorage.getItem(OPERATOR_TOKEN_STORAGE_KEY) ?? '').trim();
  } catch {
    return '';
  }
}

export function OperationsPage() {
  const [operatorToken, setOperatorToken] = useState(readStoredOperatorToken);
  const [tokenDraft, setTokenDraft] = useState('');
  const [services, setServices] = useState<ServicesData | null>(null);
  const [instances, setInstances] = useState<InstancesData | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilityItem[]>([]);
  const [audit, setAudit] = useState<AuditEvent[]>([]);
  const [selectedRef, setSelectedRef] = useState(initialSelectedRef);
  const [detail, setDetail] = useState<CapabilityItem | null>(null);
  const [lastObservedAt, setLastObservedAt] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [reason, setReason] = useState('');
  const [changeError, setChangeError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const selectedRefRef = useRef(selectedRef);
  selectedRefRef.current = selectedRef;

  const authOverrideHeaders = useCallback((): Record<string, string> | undefined => {
    return operatorToken ? { authorization: `Bearer ${operatorToken}` } : undefined;
  }, [operatorToken]);

  const applyOperatorToken = () => {
    const trimmed = tokenDraft.trim();
    if (!trimmed) return;
    try {
      window.sessionStorage.setItem(OPERATOR_TOKEN_STORAGE_KEY, trimmed);
    } catch {}
    setOperatorToken(trimmed);
    setTokenDraft('');
    setPreview(null);
    setChangeError(null);
    setResult(null);
  };

  const clearOperatorToken = () => {
    try {
      window.sessionStorage.removeItem(OPERATOR_TOKEN_STORAGE_KEY);
    } catch {}
    setOperatorToken('');
    setTokenDraft('');
    setPreview(null);
    setChangeError(null);
    setResult(null);
  };

  const loadDetail = useCallback(async (ref: string, headers?: Record<string, string>) => {
    if (!ref) {
      setDetail(null);
      return;
    }
    try {
      const next = await apiRequest<CapabilityItem>(
        `/api/v2/capabilities/${encodeURIComponent(ref)}`,
        { headers },
      );
      setDetail(next);
    } catch {
      setDetail(null);
    }
  }, []);

  const loadAll = useCallback(
    async (explicitRef?: string) => {
      const headers = authOverrideHeaders();
      try {
        const ref = explicitRef ?? selectedRefRef.current;
        const [nextServices, nextInstances, nextCapabilities, nextAudit] = await Promise.all([
          apiRequest<ServicesData>('/api/v2/services', { headers }),
          apiRequest<InstancesData>('/api/v2/instances', { headers }),
          apiRequest<{ items: CapabilityItem[] }>('/api/v2/capabilities', { headers }),
          apiRequest<{ items: AuditEvent[] }>('/api/v2/audit-events?limit=30', { headers }),
        ]);
        setServices(nextServices);
        setInstances(nextInstances);
        setCapabilities(nextCapabilities.items);
        setAudit(nextAudit.items);
        setLastObservedAt(nextServices.observedAt);
        setRefreshError(null);
        let target = ref;
        if (!nextCapabilities.items.some((item) => item.ref === target)) {
          target =
            nextCapabilities.items.find((item) => item.ref === 'agent.analyze@1')?.ref ??
            nextCapabilities.items[0]?.ref ??
            '';
          if (target && target !== ref) setSelectedRef(target);
        }
        await loadDetail(target, headers);
      } catch (error) {
        setRefreshError(errorText(error));
      }
    },
    [authOverrideHeaders, loadDetail],
  );

  useEffect(() => {
    void loadAll();
    const timer = window.setInterval(() => void loadAll(), 5000);
    return () => window.clearInterval(timer);
  }, [loadAll]);

  const refresh = () => {
    setResult(null);
    void loadAll();
  };

  const selectCapability = (ref: string) => {
    setSelectedRef(ref);
    setPreview(null);
    setChangeError(null);
    setResult(null);
    void loadDetail(ref, authOverrideHeaders());
  };

  const openPreview = async (action: string, targetType: string, targetId: string) => {
    if (busyRef.current || !operatorToken) return;
    busyRef.current = true;
    setBusy(true);
    setChangeError(null);
    setResult(null);
    try {
      const data = await apiRequest<Omit<PreviewData, 'requestId'>>('/api/v2/changes/preview', {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: { action, targetType, targetId, reason: reason.trim() || undefined },
      });
      setPreview({ ...data, requestId: `ui-${data.previewId}` });
    } catch (error) {
      setChangeError(errorText(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const confirmPreview = async () => {
    if (!preview) return;
    if (busyRef.current || !operatorToken) return;
    busyRef.current = true;
    setBusy(true);
    setChangeError(null);
    try {
      const response = await apiRequest<{
        applied: boolean;
        revision: number;
        auditEventId: string;
        action: string;
        targetType: string;
        targetId: string;
      }>('/api/v2/changes', {
        method: 'POST',
        headers: { authorization: `Bearer ${operatorToken}` },
        body: {
          previewId: preview.previewId,
          requestId: preview.requestId,
          reason: reason.trim() || undefined,
        },
      });
      setResult(
        `${actionLabel(response.action)}已生效 · 策略修订号 ${response.revision} · 审计记录 ${response.auditEventId}`,
      );
      setPreview(null);
      setReason('');
      await loadAll(selectedRefRef.current);
    } catch (error) {
      setChangeError(errorText(error));
      if ((error as { code?: string }).code === 'PREVIEW_STALE') {
        setPreview(null);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const onlineInstancesByRef = new Map<string, number>();
  for (const instance of instances?.items ?? []) {
    for (const binding of instance.bindings) {
      if (instance.state === 'ONLINE') {
        onlineInstancesByRef.set(binding.ref, (onlineInstancesByRef.get(binding.ref) ?? 0) + 1);
      }
    }
  }
  const capByRef = new Map(capabilities.map((item) => [item.ref, item]));
  const selectedCapability = capsById(capabilities, selectedRef);
  const selectedInstance =
    instances?.items.find((instance) => instance.instanceId === preview?.targetId) ?? null;
  const readonly = !operatorToken;

  return (
    <div className="extension-page operations-page" data-testid="operations-page">
      <style>{OPS_CSS}</style>
      <div className="extension-toolbar ops-toolbar">
        <div>
          <h2>运行管理</h2>
          <p className="muted">先看业务影响：哪些订单在等、为什么等、现在能做什么。</p>
        </div>
        <div className="toolbar-actions ops-toolbar-actions">
          <div className="ops-auth" data-testid="ops-auth">
            {operatorToken ? (
              <>
                <span className="pill ok" data-testid="ops-auth-status">运维已认证</span>
                <button
                  type="button"
                  className="btn"
                  data-testid="ops-token-clear"
                  onClick={clearOperatorToken}
                >
                  退出运维
                </button>
              </>
            ) : (
              <>
                <input
                  type="password"
                  aria-label="运维签名令牌"
                  data-testid="ops-token-input"
                  placeholder="输入运维签名令牌（ains1.…）"
                  value={tokenDraft}
                  onChange={(event) => setTokenDraft(event.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  data-testid="ops-token-apply"
                  disabled={!tokenDraft.trim()}
                  onClick={applyOperatorToken}
                >
                  启用运维权限
                </button>
              </>
            )}
          </div>
          <button type="button" className="btn" data-testid="ops-refresh" onClick={refresh}>
            刷新
          </button>
        </div>
      </div>

      <div className="ops-observation" data-testid="ops-observed-at">
        {lastObservedAt ? `数据观测时间 ${displayTime(lastObservedAt)}` : '正在读取观测数据…'}
        {instances ? ` · ${instances.summary.online} 个实例在线 · ${instances.summary.busy} 个繁忙` : ''}
      </div>

      {refreshError && (
        <div className="error-box" role="alert" data-testid="ops-error">
          刷新失败：{refreshError}
          {lastObservedAt ? `。仍显示 ${displayTime(lastObservedAt)} 的观测结果，不把实例误报为离线。` : ''}
        </div>
      )}
      {readonly && (
        <div className="notice-box" data-testid="ops-readonly">
          当前为只读模式（仅持有 user 凭证），可以查看状态与影响；输入有效的运维签名令牌后可执行暂停、恢复、排空和生命周期操作。
        </div>
      )}
      {result && (
        <div className="success-box" role="status" data-testid="ops-result">
          {result}
        </div>
      )}

      {services && (
        <div className="summary-grid ops-summary">
          <div className="summary-card">
            <span>服务</span>
            <strong>{services.summary.serviceCount}</strong>
          </div>
          <div className="summary-card">
            <span>待领取</span>
            <strong>{services.summary.queuedTasks + services.summary.backoffTasks}</strong>
          </div>
          <div className="summary-card">
            <span>执行中</span>
            <strong>{services.summary.leasedTasks}</strong>
          </div>
          <div className="summary-card">
            <span>待处理超时</span>
            <strong>{services.summary.expiredTasks}</strong>
          </div>
        </div>
      )}

      <div className="ops-layout">
        <section className="panel" data-testid="ops-services">
          <div className="card-heading">
            <div>
              <h3>服务与能力版本</h3>
              <p className="muted">排队数字来自运行任务；点击能力版本查看受影响订单与操作。</p>
            </div>
          </div>
          {!services && !refreshError && <div className="loading-box">正在加载服务状态…</div>}
          {services && services.items.length === 0 && (
            <div className="empty-state">还没有已发布的服务。</div>
          )}
          {(services?.items ?? []).map((service) => {
            const onlineCount = (instances?.items ?? []).filter(
              (instance) =>
                instance.state === 'ONLINE' && instance.serviceIds.includes(service.serviceId),
            ).length;
            const allPaused = service.capabilities.every(
              (capability) => capByRef.get(capability.ref)?.paused,
            );
            return (
              <div className="ops-service" key={service.serviceId}>
                <div className="ops-service-head">
                  <div>
                    <strong>{service.title}</strong>
                    <p className="muted">{service.description}</p>
                  </div>
                  <span
                    className={`state ${
                      allPaused ? 'state-cancelled' : onlineCount > 0 ? 'state-completed' : 'state-running'
                    }`}
                  >
                    {allPaused ? '已暂停' : onlineCount > 0 ? '有实例在线' : '暂无在线实例'}
                  </span>
                </div>
                <div className="task-meta">
                  排队 {service.queuedTasks} · 退避 {service.backoffTasks} · 执行中 {service.leasedTasks} ·
                  过期待扫 {service.expiredTasks} · {onlineCount} 个实例在线
                </div>
                <div className="ops-capability-list">
                  {service.capabilities.map((capability) => {
                    const meta = capByRef.get(capability.ref);
                    const active = selectedRef === capability.ref;
                    return (
                      <button
                        key={capability.ref}
                        type="button"
                        className={active ? 'ops-capability active' : 'ops-capability'}
                        data-testid={`ops-capability-${capability.ref}`}
                        onClick={() => selectCapability(capability.ref)}
                      >
                        <span className="ops-capability-title">
                          {capability.title}
                          <small>第 {capability.version} 版</small>
                        </span>
                        <span className="ops-capability-meta">
                          {meta?.paused ? '已暂停' : lifecycleLabel(meta?.lifecycle)} · 排队{' '}
                          {capability.queuedTasks + capability.backoffTasks} · 执行中{' '}
                          {capability.leasedTasks}
                          {capability.expiredTasks > 0 ? ` · 待处理超时 ${capability.expiredTasks}` : ''}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </section>

        <section className="panel" data-testid="ops-capability-detail">
          {!selectedCapability && <div className="empty-state">选择一项能力版本查看运行影响。</div>}
          {selectedCapability && detail && (
            <>
              <div className="card-heading">
                <div>
                  <h3>{detail.title}</h3>
                  <p className="muted">{detail.description}</p>
                </div>
                <div className="ops-badges">
                  <span className={`state ${detail.paused ? 'state-cancelled' : 'state-completed'}`}>
                    {detail.paused ? '已暂停' : '未暂停'}
                  </span>
                  <span className={`state ${detail.bindable ? 'state-completed' : 'state-cancelled'}`}>
                    {detail.bindable ? '可绑新流程' : '不可绑新流程'}
                  </span>
                </div>
              </div>
              <div className="ops-eligibility" data-testid="ops-eligibility">
                {detail.eligibility?.dispatchable ? (
                  <>
                    <strong>可以接单</strong>：{detail.eligibility.ready} 个就绪实例，剩余{' '}
                    {detail.eligibility.availableSlots} 个执行位。
                  </>
                ) : (
                  <>
                    <strong>暂时不能接单</strong>：
                    {reasonLabel(detail.eligibility?.reason ?? detail.bindableReason)}。
                    {detail.eligibility?.excluded?.length
                      ? ` 当前 ${detail.eligibility.candidates} 个候选实例：${detail.eligibility.excluded
                          .map((item) => `${reasonLabel(item.reason)} ${item.count} 个`)
                          .join('，')}。`
                      : ''}
                  </>
                )}
              </div>
              <div className="ops-impact">
                <h4>受影响订单与阻塞步骤</h4>
                <div data-testid="ops-blocked-orders">
                  {detail.impact?.futureSteps.length ? (
                    <ul className="plain-list">
                      {detail.impact.futureSteps.map((step) => (
                        <li key={`${step.processId}:${step.stepId}`}>
                          <span>
                            订单 <strong>{step.businessKey}</strong> 正在等待{' '}
                            {step.stepId === 'analyze'
                              ? '内容分析'
                              : step.stepId === 'fetch'
                                ? '抓取内容'
                                : step.stepId === 'save'
                                  ? '保存结果'
                                  : step.stepId}
                          </span>
                          <details>
                            <summary>技术详情</summary>
                            <small>
                              流程 {step.workflowId} 第 {step.workflowVersion} 版 · 步骤{' '}
                              <code>{step.stepId}</code> · 流程标识 <code>{step.processId}</code>
                            </small>
                          </details>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="muted">当前没有等待此版本的运行中订单。</div>
                  )}
                </div>
                <h4>使用方</h4>
                <div data-testid="ops-consumers">
                  {detail.consumers.length ? (
                    <ul className="plain-list">
                      {detail.consumers.map((consumer) => (
                        <li key={`${consumer.workflowId}@${consumer.version}:${consumer.stepId}`}>
                          <span>
                            {consumer.title}（第 {consumer.version} 版）· 步骤 {consumer.stepId}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="muted">暂无流程绑定此版本。</div>
                  )}
                </div>
                <h4>提供此版本的实例</h4>
                <div data-testid="ops-instances">
                  {(instances?.items ?? []).filter((instance) =>
                    instance.bindings.some((binding) => binding.ref === detail.ref),
                  ).length === 0 ? (
                    <div className="muted">暂无实例提供此版本。</div>
                  ) : (
                    <ul className="plain-list">
                      {(instances?.items ?? [])
                        .filter((instance) =>
                          instance.bindings.some((binding) => binding.ref === detail.ref),
                        )
                        .map((instance) => {
                          const binding = instance.bindings.find((item) => item.ref === detail.ref);
                          return (
                            <li key={instance.instanceId}>
                              <span>
                                <strong>{instance.instanceId}</strong> · {STATE_COPY[instance.state] ?? instance.state}
                                {binding?.readiness === 'READY'
                                  ? ' · 已就绪'
                                  : ` · ${reasonLabel(binding?.reason ?? binding?.readiness ?? 'NOT_READY')}`}
                              </span>
                              <small>
                                执行位 {instance.activeLeases}/{instance.maxConcurrency} 已占 ·
                                {binding?.blockedReasons?.length
                                  ? ` 阻塞：${binding.blockedReasons.map((item) => reasonLabel(item)).join('、')}`
                                  : ' 可领取'}
                              </small>
                            </li>
                          );
                        })}
                    </ul>
                  )}
                </div>
              </div>

              <div className="ops-actions">
                <button
                  type="button"
                  className="btn"
                  data-testid="ops-pause-capability"
                  disabled={readonly || busy}
                  onClick={() => void openPreview('pause', 'capability', detail.ref)}
                >
                  暂停此能力版本
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="ops-resume-capability"
                  disabled={readonly || busy}
                  onClick={() => void openPreview('resume', 'capability', detail.ref)}
                >
                  恢复此能力版本
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="ops-deprecate-capability"
                  disabled={readonly || busy}
                  onClick={() => void openPreview('deprecate', 'capability', detail.ref)}
                >
                  弃用此版本
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="ops-retire-capability"
                  disabled={readonly || busy}
                  onClick={() => void openPreview('retire', 'capability', detail.ref)}
                >
                  退役此版本
                </button>
              </div>

              <details className="tech-details">
                <summary>技术详情（版本标识、实例与实现）</summary>
                <div className="tech-details-body">
                  <div className="tech-facts">
                    <div>
                      <span>能力标识</span>
                      <code>{detail.ref}</code>
                    </div>
                    <div>
                      <span>负责服务</span>
                      <code>{detail.serviceId}</code>
                    </div>
                    <div>
                      <span>生命周期</span>
                      <code>{detail.lifecycle}</code>
                    </div>
                    <div>
                      <span>可绑定原因</span>
                      <code>{detail.bindableReason ?? '—'}</code>
                    </div>
                    <div>
                      <span>暂停层</span>
                      <code>
                        {detail.pauseReasons.length
                          ? detail.pauseReasons
                              .map((layer) => `${layer.code}:${layer.targetId}`)
                              .join(', ')
                          : '—'}
                      </code>
                    </div>
                  </div>
                </div>
              </details>
            </>
          )}
          {selectedCapability && !detail && <div className="loading-box">正在读取能力详情…</div>}
        </section>
      </div>

      <section className="panel" data-testid="ops-instances-section">
        <div className="card-heading">
          <div>
            <h3>运行实例</h3>
            <p className="muted">排空会停止新领取；已领取的任务仍可完成或延迟到租约结束。</p>
          </div>
        </div>
        {!instances && <div className="loading-box">正在加载实例…</div>}
        {instances && instances.items.length === 0 && (
          <div className="empty-state">还没有接入的实例。</div>
        )}
        <div className="ops-instance-list">
          {(instances?.items ?? []).map((instance) => (
            <div className="ops-instance" key={instance.instanceId} data-testid={`ops-instance-${instance.instanceId}`}>
              <div className="ops-service-head">
                <div>
                  <strong>{instance.instanceId}</strong>
                  <div className="task-meta">
                    {instance.serviceIds.length} 项服务 · 执行位 {instance.activeLeases}/{instance.maxConcurrency} 已占 ·
                    剩余 {instance.remainingSlots}
                  </div>
                </div>
                <span className={`state ${instance.state === 'ONLINE' ? 'state-completed' : 'state-running'}`}>
                  {STATE_COPY[instance.state] ?? instance.state}
                </span>
              </div>
              <div className="task-meta">
                提供 {instance.bindings.length} 项能力
              </div>
              <details>
                <summary>技术详情（会话、版本与阻塞原因）</summary>
                <div className="task-meta">
                  会话 <code>{instance.sessionId}</code> · 第 {instance.generation} 代次 · 心跳{' '}
                  {displayTime(instance.lastSeenAt)}
                </div>
                <div className="task-meta">
                  {instance.bindings.map((binding) => (
                    <div key={binding.ref}>
                      <code>{binding.ref}</code> · {binding.readiness}
                      {binding.blockedReasons.length
                        ? ` · ${binding.blockedReasons.map((item) => reasonLabel(item)).join('、')}`
                        : ' · 可领取'}
                    </div>
                  ))}
                </div>
              </details>
              <div className="ops-actions">
                <button
                  type="button"
                  className="btn"
                  data-testid={`ops-drain-${instance.instanceId}`}
                  disabled={readonly || busy}
                  onClick={() => void openPreview('drain', 'instance', instance.instanceId)}
                >
                  排空此实例
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid={`ops-undrain-${instance.instanceId}`}
                  disabled={readonly || busy}
                  onClick={() => void openPreview('undrain', 'instance', instance.instanceId)}
                >
                  取消排空
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {preview && (
        <section className="panel ops-preview" data-testid="ops-preview">
          <div className="card-heading">
            <div>
              <h3>
                确认{actionLabel(preview.action)}：{preview.targetId}
              </h3>
              <p className="muted">
                预览绑定当前策略修订号 {preview.revision}，提交时会重新检查；期间他人变更会要求重新预览。
              </p>
            </div>
            <span className={`state ${preview.allowed ? 'state-running' : 'state-cancelled'}`}>
              {preview.allowed ? '可以提交' : '存在阻塞项'}
            </span>
          </div>
          <div className="ops-preview-grid">
            <div>
              <h4>影响范围</h4>
              <ul className="plain-list">
                <li>
                  <span>受影响服务：{preview.impact.affected.services.join('、') || '—'}</span>
                </li>
                <li>
                  <span>受影响能力版本：{preview.impact.affected.capabilities.join('、') || '—'}</span>
                </li>
                <li>
                  <span>
                    受影响流程：{preview.impact.affected.workflows.length} 个版本 ·
                    在途租约 {preview.impact.affected.activeLeases} · 排队 {preview.impact.affected.queuedTasks}
                  </span>
                </li>
                <li>
                  <span>
                    生效后：{preview.impact.after.paused ? '停止新领取' : '允许领取'}
                    {preview.impact.after.draining ? ' · 停止新领取（排空）' : ''}
                    {preview.impact.after.lifecycle
                      ? ` · 生命周期 ${lifecycleLabel(preview.impact.after.lifecycle)}`
                      : ''}
                  </span>
                </li>
              </ul>
              {preview.impact.futureSteps.length > 0 && (
                <div className="task-meta">
                  等待中的订单：
                  {preview.impact.futureSteps
                    .map((step) => `${step.businessKey}（${step.stepId}）`)
                    .join('、')}
                </div>
              )}
              {preview.impact.blockers.length > 0 && (
                <div className="error-box" role="alert">
                  <strong>阻塞项</strong>
                  <ul className="plain-list">
                    {preview.impact.blockers.map((blocker, index) => (
                      <li key={`${blocker.code}-${index}`}>{blocker.message}</li>
                    ))}
                  </ul>
                </div>
              )}
              {preview.impact.pendingConfirmation.length > 0 && (
                <div className="muted">待确认来源：外部订阅者与历史客户端未纳入本地索引。</div>
              )}
            </div>
            <div>
              <label htmlFor="ops-reason">操作原因（写入审计）</label>
              <textarea
                id="ops-reason"
                data-testid="ops-reason"
                rows={3}
                value={reason}
                placeholder="例如：分析模型暂时不可用，先暂停第 1 版"
                onChange={(event) => setReason(event.target.value)}
              />
              {changeError && (
                <div className="error-box" role="alert" data-testid="ops-change-error">
                  {changeError}
                </div>
              )}
              <div className="ops-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="ops-confirm"
                  disabled={busy || readonly || !preview.allowed}
                  onClick={() => void confirmPreview()}
                >
                  {busy ? '提交中…' : '确认提交'}
                </button>
                <button
                  type="button"
                  className="btn"
                  data-testid="ops-cancel"
                  disabled={busy}
                  onClick={() => {
                    setPreview(null);
                    setChangeError(null);
                  }}
                >
                  取消
                </button>
              </div>
              {selectedInstance && (
                <div className="task-meta">目标实例当前状态：{STATE_COPY[selectedInstance.state] ?? selectedInstance.state}</div>
              )}
            </div>
          </div>
        </section>
      )}
      {changeError && !preview && (
        <div className="error-box" role="alert" data-testid="ops-change-error">
          {changeError}
        </div>
      )}

      <section className="panel" data-testid="ops-audit">
        <div className="card-heading">
          <div>
            <h3>最近操作与审计</h3>
            <p className="muted">记录谁在什么时候因为什么改变了什么，以及被拒绝的尝试。</p>
          </div>
        </div>
        {audit.length === 0 ? (
          <div className="muted">还没有管理记录。</div>
        ) : (
          <ul className="ops-audit-list">
            {audit.map((event) => (
              <li key={event.eventId} data-testid="ops-audit-item">
                <div className="ops-audit-head">
                  <strong>{EVENT_COPY[event.type] ?? event.type}</strong>
                  <span className="muted">{displayTime(event.occurredAt)}</span>
                </div>
                <div className="task-meta">
                  操作人 {event.actor} · 对象 {event.targetType ?? '—'} {event.targetId ?? ''}
                  {event.reason ? ` · 原因：${event.reason}` : ''}
                  {event.type === 'change.rejected' && event.reason ? ` · 拒绝原因 ${reasonLabel(event.reason)}` : ''}
                </div>
                <details>
                  <summary>技术详情</summary>
                  <pre>{JSON.stringify({ before: event.before, after: event.after, traceId: event.traceId }, null, 2)}</pre>
                </details>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function capsById(items: CapabilityItem[], ref: string): CapabilityItem | undefined {
  return items.find((item) => item.ref === ref);
}
