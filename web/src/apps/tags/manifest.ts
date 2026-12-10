// The tags section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'tags',
  title: 'tags.title',
  icon: 'tags',
  plugin: null,
  nav: { order: 100, path: '/tags' },
  // /tags?tag=<id> opens a tag, ?abac=<name> an admin tag, ?new=1 the new-tag dialog.
  // /tagged/<name> is the old tagged page's address (Files, list chips, the admin and
  // profile pages link to it): the screen opens the tag of that name.
  routes: [
    { path: '/tags', load: () => import('./TagsScreen') },
    { path: '/tagged/:name+', load: () => import('./TagsScreen') },
  ],
  actions: async () => (await import('./actions')).default,
  search: async () => (await import('./search')).default,
};

export default manifest;
