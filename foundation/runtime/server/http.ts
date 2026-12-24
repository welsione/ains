import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from '../core/errors.js';
import type { TenantContext } from '../core/context.js';

export interface TenantContextDefaults {
  tenantId?: string;
  appId?: string;
  userId?: string;
}

export function contextFromRequest(
  request: FastifyRequest,
  defaults: TenantContextDefaults = {},
): TenantContext {
  const headers = request.headers;
  const pick = (name: string, fallback: string): string => {
    const raw = headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return (value ?? '').toString().trim() || fallback;
  };
  return {
    tenantId: pick('x-tenant-id', defaults.tenantId ?? 'demo-tenant'),
    appId: pick('x-app-id', defaults.appId ?? 'demo-app'),
    userId: pick('x-user-id', defaults.userId ?? 'demo-user'),
  };
}

export function ok(data: unknown, msg = 'ok'): { status: number; msg: string; data: unknown } {
  return { status: 0, msg, data };
}

export function installHttpErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.status).send({
        status: error.status,
        code: error.code,
        msg: error.message,
        details: error.details,
      });
    }
    const statusCode = (error as { statusCode?: number }).statusCode ?? 500;
    const message = error instanceof Error ? error.message : 'internal error';
    return reply.code(statusCode).send({
      status: statusCode,
      code: 'INTERNAL_ERROR',
      msg: message,
    });
  });
}
