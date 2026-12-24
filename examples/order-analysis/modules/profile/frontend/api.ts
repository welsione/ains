import { apiGet, apiPost } from '../../../../../foundation/runtime/web/api.js';
import type { ProfileStateV1 } from '../../../../../.ains/generated/modules/profile/contracts/profile-state/v1.js';
import type { ProfileUpdateResponseV1 } from '../../../../../.ains/generated/modules/profile/contracts/profile-update-response/v1.js';
import type { OrderViewV1 } from '../../../../../.ains/generated/modules/profile/contracts/order-view/v1.js';
import type { OrderCreateResponseV1 } from '../../../../../.ains/generated/modules/profile/contracts/order-create-response/v1.js';

export type ProfileState = ProfileStateV1;
export type ProfileUpdateResponse = ProfileUpdateResponseV1;
export type OrderView = OrderViewV1;

export function apiGetProfile(): Promise<ProfileStateV1> {
  return apiGet<ProfileStateV1>('/api/profile');
}

export function apiUpdateProfile(body: {
  requestId: string;
  displayName: string;
  address: string;
}): Promise<ProfileUpdateResponseV1> {
  return apiPost<ProfileUpdateResponseV1>('/api/profile/display-name', body);
}

export function apiRetryProfileEvent(eventId: string): Promise<ProfileStateV1> {
  return apiPost<ProfileStateV1>(
    `/api/profile/events/${encodeURIComponent(eventId)}/retry`,
    {},
  );
}

export function apiCreateOrder(body: {
  orderId: string;
  shippingAddress: string;
}): Promise<OrderCreateResponseV1> {
  return apiPost<OrderCreateResponseV1>('/api/orders', body);
}
