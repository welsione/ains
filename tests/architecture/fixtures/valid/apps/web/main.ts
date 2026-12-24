import { getTask } from '../../foundation/runtime/web/api.ts';
import { show } from '../../modules/alpha/frontend/public.ts';
import { betaView } from '../../modules/beta/frontend/public.ts';
export const boot = () => [getTask(), show(), betaView()];
