import { badRequest } from './errors.js';

export interface TenantContext {
  tenantId: string;
  appId: string;
  userId?: string;
  roles?: readonly ('user' | 'operator' | 'worker')[];
}

/** Compatibility alias kept for callers migrated from the single-module template. */
export type WorkflowContext = TenantContext;

export function isValidTenantContext(ctx: TenantContext): boolean {
  return Boolean(ctx.tenantId?.trim() && ctx.appId?.trim());
}

export function assertTenantContext(ctx: TenantContext): void {
  if (!isValidTenantContext(ctx)) {
    throw badRequest('TENANT_CONTEXT_REQUIRED', 'tenantId and appId are required');
  }
}
