import type { FrontendContribution, PageContribution } from '../../../../../foundation/runtime/web/contributions.js';
import type { ExtensionDefinition } from '../../../../../foundation/runtime/web/extensions.js';
import manifest from './extensions/process-timeline.extension.json' with { type: 'json' };
import { ProcessStateSummaryRenderer } from './extensions/amis/ProcessStateSummary.js';
import { ProcessTimeline } from './extensions/ProcessTimeline.js';
import { OrdersPage } from './pages/OrdersPage.js';

const ordersPage: PageContribution = {
  id: 'analyses',
  title: '订单分析',
  component: OrdersPage,
  order: 10,
};

const timelineExtension: ExtensionDefinition = {
  manifest,
  component: ProcessTimeline,
};

export const contribution: FrontendContribution = {
  pages: [ordersPage],
  extensions: [{ extension: timelineExtension, order: 30 }],
  amisRenderers: [{ type: 'process-state-summary', component: ProcessStateSummaryRenderer }],
};

export { OrdersPage, ProcessTimeline, timelineExtension };
export { apiListProcesses } from './api.js';
