import { alphaBackend } from '../../modules/alpha/backend/public.ts';
import { betaBackend } from '../../modules/beta/backend/public.ts';
import { joinPath } from '../../foundation/runtime/server/db.ts';
export const boot = () => [alphaBackend(), betaBackend(), joinPath('a', 'b')];
