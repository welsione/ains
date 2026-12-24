import type { FrontendContribution, PageContribution } from '../../../foundation/runtime/web/contributions.js';
import { WorkflowManagerPage } from './pages/WorkflowManagerPage.js';

const workflowManagerPage: PageContribution = {
  id: 'workflows',
  title: '流程管理',
  component: WorkflowManagerPage,
  order: 50,
};

export const contribution: FrontendContribution = {
  pages: [workflowManagerPage],
};

export { WorkflowManagerPage, workflowManagerPage };
export { apiWorkflows } from './api.js';
