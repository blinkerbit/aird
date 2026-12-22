// The Planner (docs/planner-release.md E): My tasks, Lists and Polls in one
// space, for people with the 'planner' flag. It stands in for Lists and Polls
// in the nav, and their links open here; their screens and code stay theirs.
// Keep this file small: it is in the first load.
import type { SectionManifest } from '@contracts/section';

/** /lists?id=… and /polls?id=… as Planner addresses (old links, chat cards, mail). */
const PARAMS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  lists: { id: 'list', note: 'note', new: 'newList' },
  polls: { id: 'poll', new: 'newPoll' },
};

export function plannerUrl(from: 'lists' | 'polls', search = '', hash = ''): string {
  const old = new URLSearchParams(search);
  const next = new URLSearchParams();
  for (const [key, to] of Object.entries(PARAMS[from] ?? {})) {
    const value = old.get(key);
    if (value) next.set(to, value);
  }
  const id = /^#([\w-]{1,64})$/.exec(hash)?.[1];
  if (id) next.set(from === 'lists' ? 'list' : 'poll', id);
  if (!next.has('list') && !next.has('poll') && !next.has('note')) next.set('view', from);
  return `/planner?${next.toString()}`;
}

const manifest: SectionManifest = {
  id: 'planner',
  title: 'planner.title',
  icon: 'list-checks',
  plugin: 'lists',
  flag: 'planner',
  // The badge counts changes in shared lists you haven't seen (Lists' always-on part sets it).
  nav: { order: 50, path: '/planner', badge: 'lists', replaces: ['lists', 'polls'] },
  // /planner: My tasks; ?list=<id>[&note=<line>], ?note=<line>, ?poll=<id>, ?view=lists|polls|decisions|tasks.
  routes: [{ path: '/planner', load: () => import('./PlannerScreen') }],
  legacyUrls: [
    { match: /^\/lists\/?(\?[^#]*)?(#.*)?$/, to: (match) => plannerUrl('lists', match[1], match[2]) },
    { match: /^\/polls\/?(\?[^#]*)?(#.*)?$/, to: (match) => plannerUrl('polls', match[1], match[2]) },
  ],
  actions: async () => (await import('./actions')).default,
  settings: [
    // The list the My tasks box adds to.
    { key: 'planner.add_list', default: '', scope: 'device' },
    // Lists or Polls in the rail.
    { key: 'planner.rail', default: 'lists', scope: 'device' },
    // My tasks: assigned to me, created by me, or all I can see.
    { key: 'planner.scope', default: 'assigned', scope: 'account' },
  ],
};

export default manifest;
