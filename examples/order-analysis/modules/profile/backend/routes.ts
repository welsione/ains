import type { FastifyInstance } from 'fastify';
import { contextFromRequest, ok } from '../../../../../foundation/runtime/server/http.js';
import type { OrderCreateRequest } from '../../../../../.ains/generated/modules/profile/contracts/order-create-request.js';
import type { ProfileUpdateRequest } from '../../../../../.ains/generated/modules/profile/contracts/profile-update-request.js';
import type { ProfileDomainService } from './domain.js';

export interface ProfileRouteDependencies {
  domain: ProfileDomainService;
}

export function registerProfileRoutes(
  app: FastifyInstance,
  dependencies: ProfileRouteDependencies,
): void {
  const { domain } = dependencies;

  app.get('/api/profile', async (request) => {
    const context = contextFromRequest(request);
    return ok(domain.getProfile(context));
  });

  app.post('/api/profile/display-name', async (request, reply) => {
    const context = contextFromRequest(request);
    const body = (request.body ?? {}) as ProfileUpdateRequest;
    const result = domain.updateProfile(context, body);
    reply.code(result.idempotent ? 200 : 201);
    return ok({ ...result.state, idempotent: result.idempotent });
  });

  app.post('/api/profile/events/:eventId/retry', async (request) => {
    const context = contextFromRequest(request);
    const { eventId } = request.params as { eventId: string };
    return ok(domain.retryEvent(context, eventId));
  });

  app.post('/api/orders', async (request, reply) => {
    const context = contextFromRequest(request);
    const body = (request.body ?? {}) as OrderCreateRequest;
    const result = domain.createOrder(context, body);
    reply.code(result.idempotent ? 200 : 201);
    return ok(result);
  });

  app.get('/api/orders/:orderId', async (request) => {
    const context = contextFromRequest(request);
    const { orderId } = request.params as { orderId: string };
    return ok({ order: domain.getOrder(context, orderId) });
  });
}
