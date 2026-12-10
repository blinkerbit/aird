// The contacts section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'contacts',
  title: 'contacts.title',
  icon: 'contacts',
  plugin: 'contacts',
  nav: { order: 40, path: '/contacts' },
  routes: [{ path: '/contacts', load: () => import('./ContactsScreen') }],
};

export default manifest;
