import type { FrontendContribution, PageContribution } from '../../../../../foundation/runtime/web/contributions.js';
import { ProfileEventPanelRenderer } from './extensions/amis/ProfileEventPanel.js';
import { ProfilePage } from './pages/ProfilePage.js';

const profilePage: PageContribution = {
  id: 'profile',
  title: '客户资料',
  component: ProfilePage,
  order: 20,
};

export const contribution: FrontendContribution = {
  pages: [profilePage],
  amisRenderers: [{ type: 'profile-event-panel', component: ProfileEventPanelRenderer }],
};

export { ProfilePage, ProfileEventPanelRenderer };
export {
  apiCreateOrder,
  apiGetProfile,
  apiRetryProfileEvent,
  apiUpdateProfile,
} from './api.js';
