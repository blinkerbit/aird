// The share section: links to your files, what others sent you (/share), and
// sending files straight to another browser (/p2p). Keep this file small:
// screens and actions load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'share',
  title: 'share.title',
  icon: 'share',
  plugin: null,
  nav: { order: 55, path: '/share' },
  routes: [
    { path: '/share', load: () => import('./ShareScreen') },
    { path: '/p2p', load: () => import('./P2PScreen') },
  ],
  actions: () => import('./actions').then((module) => module.default),
};

export default manifest;
