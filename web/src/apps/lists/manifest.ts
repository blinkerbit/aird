// The lists section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'lists',
  title: 'lists.title',
  icon: 'list-checks',
  plugin: 'lists',
  // The badge counts changes in shared lists you haven't seen (AlwaysOn.tsx).
  nav: { order: 50, path: '/lists', badge: 'lists' },
  // /lists?id=<list>&note=<line> opens a list (and a line in it); ?note= alone finds the list.
  routes: [{ path: '/lists', load: () => import('./ListsScreen') }],
  // The tagged page and old bookmarks link lists as /lists#<id>.
  legacyUrls: [{ match: /^\/lists\/?#([A-Za-z0-9_-]{1,64})$/, to: (match) => `/lists?id=${match[1] ?? ''}` }],
  actions: async () => (await import('./actions')).default,
  search: async () => (await import('./search')).default,
  // '$$groceries' and '$$groceries/milk-ab12' (refs.ts).
  refs: () => import('./refs').then((m) => m.default),
  settings: [
    // Lists pinned to the top of the rail (ids), on every device.
    { key: 'lists.pinned', default: [], scope: 'account' },
    // Lists whose finished lines are hidden: { [listId]: true }.
    { key: 'lists.hide_done', default: {}, scope: 'account' },
    // Planner: the view each list shows here, { [listId]: 'outline' | 'board' | 'timeline' | 'workload' }.
    { key: 'lists.view', default: {}, scope: 'account' },
  ],
  // 'notifications' brings the ListUnread frames the badge and rail counts follow.
  liveTopics: ['lists', 'notifications'],
  alwaysOn: () => import('./AlwaysOn'),
  // Moves this section's own plain data to end-to-end once the person turns encryption on.
  e2eeMigrate: () => import('./e2ee/migrate'),
};

export default manifest;
