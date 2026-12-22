// The chat section: conversations, Secure Chat and calls. Keep this file small:
// screens, actions and the always-on layer load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'chat',
  title: 'chat.title',
  icon: 'message',
  plugin: 'direct_messages',
  nav: { order: 30, path: '/chat', badge: 'chat' },
  routes: [{ path: '/chat', load: () => import('./ChatScreen') }],
  actions: () => import('./actions').then((module) => module.chatActions()),
  alwaysOn: () => import('./always/AlwaysOn'),
  // Moves this section's own plain data to end-to-end once the person turns encryption on.
  e2eeMigrate: () => import('./e2ee/migrate'),
};

export default manifest;
