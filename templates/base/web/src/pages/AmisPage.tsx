import { useEffect, useMemo, useState } from 'react';
import { render as renderAmis } from 'amis';
import { apiPageSchema, appUrl } from '../api';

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

/**
 * Mature Amis needs a host fetcher; this is the only adapter between Amis and the
 * platform's envelope `{status, msg, data}`.
 */
async function amisFetcher(api: AmisApiRequest): Promise<{ data: unknown }> {
  const method = (api.method ?? 'get').toUpperCase();
  const resolved = appUrl(api.url);
  const url = method === 'GET' ? withQuery(resolved, api.data) : resolved;
  const response = await fetch(url, {
    method,
    headers: {
      ...(api.headers ?? {}),
      ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
    },
    body:
      method === 'GET' || method === 'HEAD'
        ? undefined
        : JSON.stringify(api.data ?? api.body ?? {}),
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { status: response.status, msg: text.slice(0, 200) };
  }
  return { data };
}

const amisOptions = {
  fetcher: amisFetcher,
  isCancel: (value: unknown) =>
    value instanceof Error ? value.name === 'AbortError' : false,
};

export function AmisPage() {
  const [schema, setSchema] = useState<AmisSchema | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    apiPageSchema('processes')
      .then((page) => {
        if (alive) setSchema(page.schema);
      })
      .catch((cause) => {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      alive = false;
    };
  }, []);

  const rendered = useMemo(() => {
    if (!schema) return null;
    try {
      return renderAmis(schema as never, { data: {} } as never, amisOptions as never);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    }
  }, [schema]);

  if (error) {
    return <div className="error-box">页面 Schema 加载失败：{error}</div>;
  }
  if (!rendered) {
    return <div className="loading-box">正在加载 Amis 页面 JSON…</div>;
  }
  return <div className="amis-host">{rendered}</div>;
}
