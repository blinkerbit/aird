// The polls section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'polls',
  title: 'polls.title',
  icon: 'vote',
  plugin: 'polls',
  nav: { order: 100, path: '/polls' },
  // /polls?id=<poll> opens a poll; ?new=1 opens the new-poll dialog.
  routes: [{ path: '/polls', load: () => import('./PollsScreen') }],
  // Chat cards ("Open full page"), the tagged page and old bookmarks link polls as /polls#<id>.
  legacyUrls: [{ match: /^\/polls\/?#([A-Za-z0-9_-]{1,64})$/, to: (match) => `/polls?id=${match[1] ?? ''}` }],
  actions: async () => (await import('./actions')).default,
  search: async () => (await import('./search')).default,
  // '%%lunch-friday' (refs.ts).
  refs: () => import('./refs').then((m) => m.default),
  liveTopics: ['polls'],
  // Moves this section's own plain data to end-to-end once the person turns encryption on.
  e2eeMigrate: () => import('./e2ee/migrate'),
};

export default manifest;
