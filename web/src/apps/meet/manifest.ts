// The meet section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'meet',
  title: 'meet.title',
  icon: 'video',
  plugin: 'meet',
  nav: { order: 70, path: '/meet' },
  routes: [
    // The hub; /meet?id=<id> opens that meeting (old links keep working).
    { path: '/meet', load: () => import('./MeetScreen') },
    // A meeting's join link, for people signed in (guests keep the server's page).
    { path: '/meet/:slug', load: () => import('./JoinScreen') },
  ],
  // //standup references: suggestions, the peek (Join, Live now) and the meeting as the large view.
  refs: () => import('./refs').then((m) => m.default),
  // Moves this section's own plain data to end-to-end once the person turns encryption on.
  e2eeMigrate: () => import('./e2ee/migrate'),
};

export default manifest;
