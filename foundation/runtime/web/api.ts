export interface ApiEnvelope<T> {
  status: number;
  msg: string;
  data: T;
  code?: string;
  details?: unknown;
}

export interface ApiError extends Error {
  code?: string;
  details?: unknown;
}

declare global {
  interface Window {
    __AINS_CONFIG__?: { apiBaseUrl?: string; authToken?: string };
  }
}

const headers = {
  'content-type': 'application/json',
};

export function configuredAuthToken(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const raw = window.__AINS_CONFIG__?.authToken;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export function configuredAuthHeaders(): Record<string, string> {
  const token = configuredAuthToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

function configuredApiBaseUrl(): string {
  if (typeof window === 'undefined') return '';
  const raw = window.__AINS_CONFIG__?.apiBaseUrl;
  return typeof raw === 'string' ? raw.replace(/\/$/, '') : '';
}

function runtimeBasePath(): string {
  if (typeof window === 'undefined') return '';
  const pathname = window.location.pathname;
  if (!pathname || pathname === '/') return '';
  if (pathname.endsWith('/')) return pathname.replace(/\/$/, '');
  const last = pathname.split('/').pop() ?? '';
  if (last.includes('.')) return pathname.slice(0, pathname.lastIndexOf('/'));
  return pathname;
}

/**
 * Prefix platform-relative paths with the current public subpath (e.g. /ai-platform-demo).
 * tunnel-router strips this prefix before forwarding to the local server; local root stays ''.
 */
export function appUrl(path: string): string {
  if (/^(?:[a-z]+:)?\/\//i.test(path)) return path;
  if (!path.startsWith('/')) return path;
  const configured = configuredApiBaseUrl();
  if (configured) return `${configured}${path}`;
  return `${runtimeBasePath()}${path}`;
}

async function parse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let body: ApiEnvelope<T>;
  try {
    body = JSON.parse(text) as ApiEnvelope<T>;
  } catch {
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 160)}`);
  }
  if (!response.ok || body.status !== 0) {
    const error = new Error(body.msg || `HTTP ${response.status}`) as ApiError;
    error.code = body.code;
    error.details = body.details;
    throw error;
  }
  return body.data;
}

export async function apiGet<T>(path: string): Promise<T> {
  const response = await fetch(appUrl(path), {
    headers: { ...headers, ...configuredAuthHeaders() },
  });
  return parse<T>(response);
}

export async function apiPost<T>(path: string, payload: unknown): Promise<T> {
  const response = await fetch(appUrl(path), {
    method: 'POST',
    headers: { ...headers, ...configuredAuthHeaders() },
    body: JSON.stringify(payload),
  });
  return parse<T>(response);
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const requestHeaders: Record<string, string> = {
    ...headers,
    ...configuredAuthHeaders(),
    ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(options.headers ?? {}),
  };
  const response = await fetch(appUrl(path), {
    method,
    headers: requestHeaders,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return parse<T>(response);
}

export function apiPageSchema(pageId: string): Promise<{
  pageId: string;
  schemaVersion: number;
  schema: Record<string, unknown>;
}> {
  return apiGet(`/api/pages/${encodeURIComponent(pageId)}`);
}
