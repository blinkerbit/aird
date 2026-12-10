// The lists section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'lists',
  title: 'lists.title',
  icon: 'list-checks',
  plugin: 'lists',
  nav: { order: 50, path: '/lists' },
  // /lists?id=<list>&note=<line> opens a list (and a line in it); ?note= alone finds the list.
  routes: [{ path: '/lists', load: () => import('./ListsScreen') }],
  // The tagged page and old bookmarks link lists as /lists#<id>.
  legacyUrls: [{ match: /^\/lists\/?#([A-Za-z0-9_-]{1,64})$/, to: (match) => `/lists?id=${match[1] ?? ''}` }],
  actions: async () => (await import('./actions')).default,
  search: async () => (await import('./search')).default,
  settings: [
    // Lists pinned to the top of the rail (ids), on every device.
    { key: 'lists.pinned', default: [], scope: 'account' },
    // Lists whose finished lines are hidden: { [listId]: true }.
    { key: 'lists.hide_done', default: {}, scope: 'account' },
  ],
  liveTopics: ['lists'],
};

export default manifest;
