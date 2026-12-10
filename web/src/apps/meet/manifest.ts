// The meet section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'meet',
  title: 'meet.title',
  icon: 'meet',
  plugin: 'meet',
  nav: { order: 70, path: '/meet' },
  routes: [{ path: '/meet', load: () => import('./MeetScreen') }],
};

export default manifest;
