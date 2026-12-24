import type { FrontendContribution, PageContribution } from '../../../foundation/runtime/web/contributions.js';
import type { ExtensionDefinition } from '../../../foundation/runtime/web/extensions.js';
import manifest from './extensions/capability-catalog.extension.json' with { type: 'json' };
import { CatalogPage } from './extensions/CatalogPage.js';
import { ServiceNodesPage } from './pages/ServiceNodesPage.js';

const serviceNodesPage: PageContribution = {
  id: 'services',
  title: '服务节点',
  component: ServiceNodesPage,
  order: 40,
};

const catalogExtension: ExtensionDefinition = {
  manifest,
  component: CatalogPage,
};

export const contribution: FrontendContribution = {
  pages: [serviceNodesPage],
  extensions: [{ extension: catalogExtension, order: 60 }],
};

export { CatalogPage, ServiceNodesPage, catalogExtension, serviceNodesPage };
export { apiCatalog, apiServiceNodes } from './api.js';
