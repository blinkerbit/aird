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
};

export default manifest;
