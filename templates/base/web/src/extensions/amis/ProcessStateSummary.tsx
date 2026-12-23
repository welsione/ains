import { useEffect, useMemo, useState } from 'react';
import type { RendererProps } from 'amis';
import { apiListProcesses, type ProcessSummary } from '../../api';

type Props = RendererProps & {
  title?: string;
  description?: string;
};

const STATES: ProcessSummary['state'][] = [
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

/**
 * 注册在 Amis 渲染器里的真实自定义组件（不是 Amis 内置组件）。
 * 它只依赖平台 API 契约，用来证明「JSON 页面 + 受控代码扩展」可以组合。
 */
export function ProcessStateSummaryRenderer(props: Props) {
  const [items, setItems] = useState<ProcessSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const result = await apiListProcesses();
        if (!alive) return;
        setItems(result.items);
        setError(null);
      } catch (cause) {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = window.setInterval(() => {
      void load();
    }, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const counts = useMemo(() => {
    const result: Record<string, number> = {
      RUNNING: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };
    for (const item of items ?? []) {
      result[item.state] = (result[item.state] ?? 0) + 1;
    }
    return result;
  }, [items]);

  const title =
    typeof props.title === 'string' ? props.title : '自定义组件 · 实时状态汇总';
  const description =
    typeof props.description === 'string'
      ? props.description
      : '由 registerRenderer 注册的 React 渲染器实现，读取平台 /api/processes 契约。';

  return (
    <section
      className="custom-summary"
      data-testid="custom-state-summary"
      data-renderer="process-state-summary"
    >
      <div className="custom-summary-head">
        <div>
          <h3>{title}</h3>
          <p className="muted">{description}</p>
        </div>
        <span className="custom-renderer-badge">Amis · registerRenderer</span>
      </div>

      {error && <div className="error-box small">自定义组件加载失败：{error}</div>}

      {!error && items === null && <div className="custom-summary-loading">加载中…</div>}

      {!error && items !== null && (
        <div className="custom-summary-grid">
          <div className="summary-metric summary-metric-total">
            <span>流程总数</span>
            <strong data-testid="summary-total">{items.length}</strong>
          </div>
          {STATES.map((state) => (
            <div key={state} className="summary-metric">
              <span>{state}</span>
              <strong data-testid={`summary-${state.toLowerCase()}`}>
                {counts[state]}
              </strong>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
