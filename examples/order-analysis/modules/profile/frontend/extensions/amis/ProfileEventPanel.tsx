import { useEffect, useState } from 'react';
import type { RendererProps } from 'amis';
import {
  apiCreateOrder,
  apiGetProfile,
  apiRetryProfileEvent,
  apiUpdateProfile,
  type OrderView,
  type ProfileState,
} from '../../api';

type Props = RendererProps;

function newRequestId(): string {
  return `ui-profile-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function errorText(code: string | null): string {
  if (code === 'SEARCH_INDEX_UNAVAILABLE') return '搜索服务暂时不可用';
  if (code === 'IDEMPOTENCY_KEY_REUSED') return '内容已变化，请重新保存';
  return '请稍后重试';
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none">
      <path d="M3.2 8.3l3 3 6.6-6.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function ProfileEventPanelRenderer(_props: Props) {
  const [state, setState] = useState<ProfileState | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [address, setAddress] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [orderId, setOrderId] = useState('ORD-SYNC-1001');
  const [order, setOrder] = useState<OrderView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orderError, setOrderError] = useState<string | null>(null);

  const load = async () => {
    try {
      const next = await apiGetProfile();
      setState(next);
      setDisplayName(next.profile?.displayName ?? '');
      setAddress(next.profile?.address ?? '');
      setLoaded(true);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setLoaded(true);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const latestEvent = state?.events[0];
  const syncFailed = latestEvent?.status === 'FAILED';
  const saveProfile = async () => {
    if (busy) return;
    if (!displayName.trim() || !address.trim()) {
      setError('请填写显示名和联系地址');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await apiUpdateProfile({
        requestId: newRequestId(),
        displayName: displayName.trim(),
        address: address.trim(),
      });
      setState(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const retryEvent = async () => {
    if (busy || !latestEvent) return;
    setBusy(true);
    setError(null);
    try {
      const next = await apiRetryProfileEvent(latestEvent.eventId);
      setState(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const createOrderSnapshot = async () => {
    if (busy) return;
    if (!orderId.trim()) {
      setOrderError('请输入订单号');
      return;
    }
    setBusy(true);
    setOrderError(null);
    try {
      const result = await apiCreateOrder({
        orderId: orderId.trim(),
        shippingAddress: address.trim() || '未填写地址',
      });
      setOrder(result.order);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setOrderError(message.includes('different shipping address') ? '这个订单已使用其他地址创建，请更换订单号' : '创建失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="extension-page profile-page-stack" data-testid="profile-event-panel" data-renderer="profile-event-panel">
      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      <section className="panel" aria-labelledby="profile-card-title">
        <h3 id="profile-card-title">联系方式</h3>
        <p className="muted">修改后会同步到搜索目录，订单里保存的地址不会改变。</p>

        {!loaded ? (
          <div className="muted">正在加载资料…</div>
        ) : (
          <div className="form-grid">
            <label className="field-block" htmlFor="profile-name-input">
              <span>显示名</span>
              <input
                id="profile-name-input"
                data-testid="profile-name-input"
                value={displayName}
                placeholder="请输入显示名"
                autoComplete="name"
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </label>
            <label className="field-block" htmlFor="profile-address-input">
              <span>联系地址</span>
              <input
                id="profile-address-input"
                data-testid="profile-address-input"
                value={address}
                placeholder="请输入联系地址"
                autoComplete="street-address"
                onChange={(event) => setAddress(event.target.value)}
              />
            </label>
            <div className="form-actions">
              <button
                type="button"
                className="btn btn-primary"
                data-testid="profile-save-button"
                disabled={busy}
                onClick={() => void saveProfile()}
              >
                {busy ? '正在保存…' : '保存资料'}
              </button>
            </div>
          </div>
        )}

        {state?.profile && (
          <div className="profile-sync-state" aria-live="polite">
            {syncFailed ? (
              <>
                <span className="status-line status-warning">
                  <span className="status-dot" aria-hidden="true" />
                  资料已保存，搜索目录暂未更新
                </span>
                <span className="muted-inline">{errorText(latestEvent?.lastError ?? null)}</span>
                <button
                  type="button"
                  className="btn"
                  data-testid="profile-retry-button"
                  disabled={busy}
                  onClick={() => void retryEvent()}
                >
                  重新同步
                </button>
              </>
            ) : (
              <span className="status-line status-success" data-testid="profile-event-status">
                <CheckIcon />
                资料已保存，搜索目录已同步
              </span>
            )}
            {syncFailed && (
              <span className="sr-only" data-testid="profile-event-status">
                待同步
              </span>
            )}
            <span className="sr-only" data-testid="profile-projection">
              {state.projection?.displayName ?? ''}
            </span>
            <span className="sr-only" data-testid="profile-version">
              第 {state.profile.version} 次更新
            </span>
          </div>
        )}

        {state && (
          <details className="tech-details">
            <summary>技术详情</summary>
            <div className="tech-details-body">
              <div>
                <span>更新次数</span>
                <strong>第 {state.profile?.version ?? 0} 次</strong>
              </div>
              <div>
                <span>搜索目录同步</span>
                <strong>
                  {syncFailed ? '待同步' : state.projection ? '已同步' : '暂无'}
                </strong>
              </div>
              <div>
                <span>最近同步尝试</span>
                <strong>{latestEvent ? `${latestEvent.attempts} 次` : '—'}</strong>
              </div>
              {latestEvent && (
                <pre>{JSON.stringify({ event: latestEvent.type, status: latestEvent.status, error: latestEvent.lastError }, null, 2)}</pre>
              )}
            </div>
          </details>
        )}
      </section>

      <section className="panel" aria-labelledby="order-snapshot-title">
        <h3 id="order-snapshot-title">订单地址快照</h3>
        <p className="muted">创建订单时会保存当时的地址，之后修改资料不会影响已有订单。</p>
        <div className="inline-form">
          <label className="field-block" htmlFor="order-snapshot-id">
            <span>订单号</span>
            <input
              id="order-snapshot-id"
              data-testid="order-snapshot-id"
              value={orderId}
              placeholder="例如 ORD-SYNC-1001"
              onChange={(event) => setOrderId(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="btn"
            data-testid="order-create-button"
            disabled={busy}
            onClick={() => void createOrderSnapshot()}
          >
            保存地址快照
          </button>
        </div>
        {orderError && (
          <div className="inline-error" role="alert">
            {orderError}
          </div>
        )}
        {order && (
          <div className="snapshot-card" data-testid="order-snapshot-address">
            <span>订单 {order.orderId} 的收货地址</span>
            <strong>{order.shippingAddress}</strong>
          </div>
        )}
      </section>
    </div>
  );
}
