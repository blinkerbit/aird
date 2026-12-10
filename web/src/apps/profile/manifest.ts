// Profile: your account, sign-in and security, app passwords, mail and
// calendar, notifications and appearance. No nav item: the account menu opens it.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'profile',
  title: 'profile.title',
  icon: 'user',
  plugin: null,
  routes: [{ path: '/profile/:page?', load: () => import('./ProfileScreen') }],
  // Shared by every section: no pushes during these hours (aird/next/core/wiring.py reads it).
  settings: [{ key: 'notify.quiet_hours', default: null, scope: 'account' }],
};

export default manifest;
