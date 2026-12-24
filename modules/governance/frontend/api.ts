import { apiGet } from '../../../foundation/runtime/web/api.js';
import type { ServiceNodesResponseV1 } from '../../../.ains/generated/modules/governance/contracts/service-nodes-response/v1.js';
import type { CapabilityCatalogV1 } from '../../../.ains/generated/modules/governance/contracts/capability-catalog/v1.js';

export type { ServiceNodesResponseV1 as ServiceNodesResponse, ServiceNodeViewV1 as ServiceNodeView, ServiceStatusV1 as ServiceStatus } from '../../../.ains/generated/modules/governance/contracts/index.js';
export type { CapabilityCatalogV1 as CapabilityCatalog } from '../../../.ains/generated/modules/governance/contracts/index.js';

export function apiServiceNodes(): Promise<ServiceNodesResponseV1> {
  return apiGet<ServiceNodesResponseV1>('/api/service-nodes');
}

export function apiCatalog(query = ''): Promise<CapabilityCatalogV1> {
  const suffix = query ? `?q=${encodeURIComponent(query)}` : '';
  return apiGet<CapabilityCatalogV1>(`/api/catalog${suffix}`);
}
