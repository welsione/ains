import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { render as renderAmis, registerRenderer } from 'amis';
import { bindAmisRegistrar } from './amis-registry.js';
import { apiPageSchema, appUrl, configuredAuthHeaders } from './api.js';

bindAmisRegistrar((renderer) => {
  registerRenderer({
    type: renderer.type,
    component: renderer.component as never,
  });
});

type AmisSchema = Record<string, unknown>;

interface AmisApiRequest {
  url: string;
  method?: string;
  data?: unknown;
  body?: unknown;
  headers?: Record<string, string>;
}

function withQuery(url: string, data: unknown): string {
  if (data === undefined || data === null) return url;
  const query =
    typeof data === 'string'
      ? data
      : new URLSearchParams(
          Object.entries(data as Record<string, unknown>)
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([key, value]) => [key, String(value)]),
        ).toString();
  if (!query) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${query}`;
}

function newIntentKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ui-${crypto.randomUUID()}`;
  }
  return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

interface AmisPageProps {
  pageId?: string;
}

export function AmisPage({ pageId = 'processes' }: AmisPageProps) {
  const [schema, setSchema] = useState<AmisSchema | null>(null);
  const [error, setError] = useState<string | null>(null);
  const intentKeyRef = useRef<string>(newIntentKey());
  const [reloadToken, setReloadToken] = useState(0);

  const fetcher = useMemo(
    () =>
      async (api: AmisApiRequest): Promise<{ data: unknown }> => {
        const method = (api.method ?? 'get').toUpperCase();
        const isStartWorkflow =
          method === 'POST' && api.url.replace(/^\/+/, '') === 'api/processes';
        const sourceData = (api.data ?? api.body ?? {}) as Record<string, unknown>;
        let payload: unknown = sourceData;
        if (isStartWorkflow && sourceData && typeof sourceData === 'object') {
          payload = { ...sourceData, businessKey: intentKeyRef.current };
        }
        const resolved = appUrl(api.url);
        const url = method === 'GET' ? withQuery(resolved, payload) : resolved;
        const response = await fetch(url, {
          method,
          headers: {
            ...(api.headers ?? {}),
            ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
            ...configuredAuthHeaders(),
          },
          body:
            method === 'GET' || method === 'HEAD'
              ? undefined
              : JSON.stringify(payload ?? {}),
        });
        const text = await response.text();
        let data: unknown = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = { status: response.status, msg: text.slice(0, 200) };
        }
        const envelope = data as { status?: number } | null;
        if (isStartWorkflow && response.ok && envelope?.status === 0) {
          intentKeyRef.current = newIntentKey();
        }
        return { data };
      },
    [],
  );

  const amisOptions = useMemo(
    () => ({
      fetcher,
      isCancel: (value: unknown) =>
        value instanceof Error && value.name === 'AbortError',
    }),
    [fetcher],
  );

  useEffect(() => {
    let alive = true;
    setError(null);
    apiPageSchema(pageId)
      .then((page) => {
        if (alive) setSchema(page.schema);
      })
      .catch((cause) => {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      alive = false;
    };
  }, [pageId, reloadToken]);

  const { rendered, renderError } = useMemo(() => {
    if (!schema) return { rendered: null, renderError: null };
    try {
      return {
        rendered: renderAmis(schema as never, { data: {} } as never, amisOptions as never),
        renderError: null,
      };
    } catch (cause) {
      return {
        rendered: null,
        renderError: cause instanceof Error ? cause.message : String(cause),
      };
    }
  }, [schema, amisOptions]);

  const retry = useCallback(() => setReloadToken((value) => value + 1), []);
  const activeError = error ?? renderError;

  if (activeError) {
    return (
      <div className="error-box" role="alert">
        <strong>页面暂时无法加载</strong>
        <span>{activeError}</span>
        <button type="button" className="btn" onClick={retry}>
          重新加载
        </button>
      </div>
    );
  }
  if (!rendered) {
    return <div className="loading-box">正在加载页面…</div>;
  }
  return <div className="amis-host">{rendered}</div>;
}
