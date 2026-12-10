// The mail section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'mail',
  title: 'mail.title',
  icon: 'mail',
  plugin: 'mail',
  nav: { order: 20, path: '/mail' },
  routes: [{ path: '/mail', load: () => import('./MailScreen') }],
};

export default manifest;
