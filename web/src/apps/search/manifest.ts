// The search section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'search',
  title: 'search.title',
  icon: 'search',
  plugin: null,
  // Off: the nav entry, actions and search hide; /search itself says "Search is off".
  flag: 'super_search',
  nav: { order: 100, path: '/search' },
  // /search?q=<text>&mode=filename&pattern=<glob> runs a search; ?path=<folder> (from
  // Files) searches that folder.
  routes: [{ path: '/search', load: () => import('./SearchScreen') }],
  actions: async () => (await import('./actions')).default,
  search: async () => (await import('./search')).default,
};

export default manifest;
