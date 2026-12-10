// Help: how to get around, reach your mail from other apps, and get support.
// No nav item: the account menu opens it.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'help',
  title: 'help.title',
  icon: 'circle-help',
  plugin: null,
  routes: [{ path: '/help', load: () => import('./HelpScreen') }],
};

export default manifest;
