// The calendar section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';
import { SETTINGS } from './settings';

const manifest: SectionManifest = {
  id: 'calendar',
  title: 'calendar.title',
  icon: 'calendar',
  plugin: 'calendar',
  nav: { order: 30, path: '/calendar' },
  routes: [{ path: '/calendar', load: () => import('./CalendarScreen') }],
  actions: () => import('./actions').then((module) => module.default),
  search: () => import('./search').then((module) => module.default),
  settings: SETTINGS,
  liveTopics: ['mail'],
  // Reminders with Join and Snooze, on every page (not only the calendar's).
  alwaysOn: () => import('./AlwaysOn'),
};

export default manifest;
