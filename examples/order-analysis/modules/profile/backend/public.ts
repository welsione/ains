export {
  DemoDomainService,
  ProfileDomainService,
} from './domain.js';
export type { DomainEventView, OrderView, ProfileState } from './domain.js';
export { registerProfileRoutes } from './routes.js';
export type { ProfileRouteDependencies } from './routes.js';
export { ensureProfileSchema } from '../database/schema.js';

import type { ServerContribution } from '../../../../../foundation/runtime/server/contribution.js';
import { ProfileDomainService } from './domain.js';
import { registerProfileRoutes } from './routes.js';
import { ensureProfileSchema } from '../database/schema.js';

export const registerServer: ServerContribution = ({ app, db, contracts }) => {
  ensureProfileSchema(db);
  registerProfileRoutes(app, { domain: new ProfileDomainService({ db, contracts }) });
};
