// The GitLab section: a folder's GitLab link, tickets, comments, merge
// requests and board. It replaces the old /gitlab page and keeps its deep link
// /gitlab?path=<folder>, which Files uses. Like the old page it has no nav
// item: people come to it from a folder. Keep this file small.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'gitlab',
  title: 'gitlab.title',
  // A core icon: this one shows (in the new-look switches) before the section's
  // own icons load. Core has no git icon yet (see the section's Asks).
  icon: 'list-checks',
  plugin: 'gitlab',
  routes: [{ path: '/gitlab', load: () => import('./GitlabScreen') }],
};

export default manifest;
