// The chat section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'chat',
  title: 'chat.title',
  icon: 'chat',
  plugin: 'direct_messages',
  nav: { order: 30, path: '/chat' },
  routes: [{ path: '/chat', load: () => import('./ChatScreen') }],
};

export default manifest;
