import { useEffect, useMemo, useState } from 'react';
import type { RendererProps } from 'amis';
import { apiListProcesses, type ProcessSummary } from '../../api';

type Props = RendererProps;

const STATE_COPY: Record<ProcessSummary['state'], string> = {
  RUNNING: '进行中',
  COMPLETED: '已完成',
  FAILED: '需要处理',
  CANCELLED: '已取消',
};

function SummaryIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none">
      <circle cx="10" cy="10" r="7.25" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10 6.2v4.3l2.7 1.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Embedded custom React renderer. Main view is a plain-language activity brief,
 * not raw status codes or machine counters.
 */
export function ProcessStateSummaryRenderer(_props: Props) {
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
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  const counts = useMemo(() => {
    const result: Record<ProcessSummary['state'], number> = {
      RUNNING: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };
    for (const item of items ?? []) result[item.state] += 1;
    return result;
  }, [items]);

  const details = (Object.keys(STATE_COPY) as ProcessSummary['state'][])
    .filter((state) => counts[state] > 0)
    .map((state) => `${counts[state]} 个${STATE_COPY[state]}`);

  return (
    <section
      className="activity-brief"
      data-testid="custom-state-summary"
      data-renderer="process-state-summary"
      aria-live="polite"
    >
      <span className="activity-brief-icon">
        <SummaryIcon />
      </span>
      {error && items === null ? (
        <span className="activity-brief-text">暂时无法读取分析活动，稍后将自动重试。</span>
      ) : items === null ? (
        <span className="activity-brief-text">正在同步分析活动…</span>
      ) : (
        <span className="activity-brief-text">
          共 <strong data-testid="summary-total">{items.length}</strong> 个分析任务
          {details.length > 0 ? ` · ${details.join('，')}` : ''}
        </span>
      )}
    </section>
  );
}
