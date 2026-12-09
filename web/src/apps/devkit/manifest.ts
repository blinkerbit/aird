// The kit gallery: every shared component in every state, at /dev/kit on
// staging servers only. Used to review the kit in all themes and in Simple mode.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'devkit',
  title: 'devkit.title',
  icon: 'sparkles',
  plugin: null,
  staging: true,
  routes: [{ path: '/dev/kit', load: () => import('./DevkitScreen') }],
  actions: async () => (await import('./actions')).default,
};

export default manifest;
