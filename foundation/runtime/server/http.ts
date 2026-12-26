import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from '../core/errors.js';
import {
  getAuthTokenService,
  type AuthenticatedContext,
} from './auth.js';

export * from './auth.js';

export function contextFromRequest(request: FastifyRequest): AuthenticatedContext {
  const raw = request.headers.authorization;
  const header = Array.isArray(raw) ? raw[0] : raw;
  const value = typeof header === 'string' ? header.trim() : '';
  const match = /^Bearer\s+(.+)$/i.exec(value);
  const token = match?.[1]?.trim();
  if (!token) {
    throw new HttpError(401, 'AUTH_REQUIRED', 'Authentication required');
  }
  const auth = getAuthTokenService(request.server);
  if (!auth) {
    throw new HttpError(500, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured');
  }
  return auth.verify(token);
}

export function ok(data: unknown, msg = 'ok'): { status: number; msg: string; data: unknown } {
  return { status: 0, msg, data };
}

export function installHttpErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.status).send({
        status: error.status,
        code: error.code,
        msg: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }
    const record = error as { statusCode?: unknown; code?: unknown; message?: unknown };
    const statusCode =
      typeof record.statusCode === 'number' && Number.isFinite(record.statusCode)
        ? record.statusCode
        : 500;
    if (statusCode >= 400 && statusCode < 500) {
      const errorCode =
        typeof record.code === 'string' && record.code.length > 0 ? record.code : 'BAD_REQUEST';
      const safeMessage =
        error instanceof Error && error.message
          ? error.message
          : typeof record.message === 'string' && record.message
            ? record.message
            : 'Bad Request';
      return reply.code(statusCode).send({
        status: statusCode,
        code: errorCode,
        msg: safeMessage,
      });
    }
    const finalStatus = statusCode >= 500 ? statusCode : 500;
    request.log.error(
      { err: error, method: request.method, url: request.url },
      'Unhandled request error',
    );
    return reply.code(finalStatus).send({
      status: finalStatus,
      code: 'INTERNAL_ERROR',
      msg: 'Internal server error',
    });
  });
}
