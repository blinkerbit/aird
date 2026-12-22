// Notifications: one place for updates that aren't chat messages (list changes,
// mentions, missed calls, meetings, calendar and bookings, shares, polls).
// Keep this file small: the screen and the always-on layer load lazily.
//
// Everyone has it (no plugin). The frame draws the nav entry its own way: on
// tablets and desktops a bell above Account that opens this route beside the
// screen (with ?view=panel), on phones a bottom-bar item like any other.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'notifications',
  title: 'notifications.title',
  icon: 'bell',
  plugin: null,
  // The order only places it on the phone's bottom bar (after Files, Mail, Calendar and Chat).
  nav: { order: 35, path: '/notifications', badge: 'notifications' },
  routes: [{ path: '/notifications', load: () => import('./NotificationsScreen') }],
  // Per group: 'push' (in Aird and pushed), 'app' (in Aird only) or 'off'; a missing group is 'push'.
  // Profile → Notifications edits it; the server reads it before making or pushing an item.
  settings: [{ key: 'notify.kinds', default: {}, scope: 'account' }],
  liveTopics: ['notifications'],
  alwaysOn: () => import('./AlwaysOn'),
};

export default manifest;
