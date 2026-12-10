// The calendar section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'calendar',
  title: 'calendar.title',
  icon: 'calendar',
  plugin: 'calendar',
  nav: { order: 30, path: '/calendar' },
  routes: [{ path: '/calendar', load: () => import('./CalendarScreen') }],
};

export default manifest;
