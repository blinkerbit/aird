// The blinks section: 24-hour text, photo and video posts. Keep this file
// small: screens and actions load lazily. Chat shows the "new blinks" line
// and the rings on avatars through the 'blinks' engine source and these
// actions.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'blinks',
  title: 'blinks.title',
  icon: 'sparkles',
  plugin: 'blinks',
  // Next to Chat; phones list it under More.
  nav: { order: 35, path: '/blinks' },
  // /blinks?new=1 opens the composer; /blinks?by=<username> that person's blinks.
  routes: [{ path: '/blinks', load: () => import('./BlinksScreen') }],
  actions: async () => (await import('./actions')).default,
  liveTopics: ['blinks'],
};

export default manifest;
