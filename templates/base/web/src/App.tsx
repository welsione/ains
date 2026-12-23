import { useEffect, useMemo, useState } from 'react';
import { apiContext, apiGet, apiPost } from './api';
import type { ContextResponse } from './api';
import { AmisPage } from './pages/AmisPage';
import { getExtensions } from './extensions/registry';
import type { ExtensionHostApi } from './extensions/registry';
import './styles.css';

type Tab = 'template' | 'extension';

const hostApi: ExtensionHostApi = {
  get: apiGet,
  post: apiPost,
};

export default function App() {
  const [tab, setTab] = useState<Tab>('template');
  const [context, setContext] = useState<ContextResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiContext()
      .then(setContext)
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  const extension = useMemo(
    () => getExtensions().find((item) => item.manifest.key === 'process-timeline'),
    [],
  );

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">JSON</div>
          <div>
            <strong>AI 原生交付平台 Demo</strong>
            <span>契约先行 · 平台唯一流程状态机 · 模板 + 扩展</span>
          </div>
        </div>
        <div className="context-pill">
          {context ? (
            <>
              <span>tenant: {context.context.tenantId}</span>
              <span>app: {context.context.appId}</span>
              <span>workflow: {context.workflows[0]?.id ?? '—'} v{context.workflows[0]?.version ?? '—'}</span>
            </>
          ) : (
            <span>加载上下文…</span>
          )}
        </div>
      </header>

      <nav className="tabs" aria-label="页面类型">
        <button
          type="button"
          className={tab === 'template' ? 'tab active' : 'tab'}
          onClick={() => setTab('template')}
        >
          模板页（Amis JSON）
        </button>
        <button
          type="button"
          className={tab === 'extension' ? 'tab active' : 'tab'}
          onClick={() => setTab('extension')}
        >
          {extension?.manifest.title ?? '扩展页'}
        </button>
        <span className="tab-hint">
          模板页 JSON 来自 <code>/api/pages/processes</code>；扩展页为 React 代码
        </span>
      </nav>

      {error && <div className="error-box">{error}</div>}

      <main className="content">
        {tab === 'template' ? (
          <AmisPage />
        ) : extension ? (
          <extension.component host={hostApi} />
        ) : (
          <div className="error-box">扩展未注册</div>
        )}
      </main>
    </div>
  );
}
