import { getTask } from '@runtime/web/api.ts';
import { betaView } from '../../beta/frontend/public.ts';
export const show = () => [getTask(), betaView()];
