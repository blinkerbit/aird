// References (docs/references-plan.md): the /r/<word>/<name> link page, the
// live topic 'refs' that keeps chips current, and the picker's memory. No nav
// entry. The chips, peek and viewer themselves are in '@kit/ref'; every other
// section registers its own kinds through its manifest's `refs`.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'refs',
  title: 'refs.title',
  icon: 'link',
  plugin: null,
  // A line's name has two parts: /r/line/<list slug>/<line name>.
  routes: [{ path: '/r/:word/:name+', load: () => import('./RefScreen') }],
  // Kinds and ids you pick most (lib/refs/frecency), per person, in this browser.
  settings: [{ key: 'refs.recent', default: {}, scope: 'device' }],
  liveTopics: ['refs'],
  alwaysOn: () => import('./AlwaysOn'),
};

export default manifest;
