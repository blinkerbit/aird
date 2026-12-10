// The mail section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';
import { MAIL_SETTINGS } from './settings/defs';

const manifest: SectionManifest = {
  id: 'mail',
  title: 'mail.title',
  icon: 'mail',
  plugin: 'mail',
  nav: { order: 20, path: '/mail', badge: 'mail' },
  routes: [
    { path: '/mail', load: () => import('./MailScreen') },
    { path: '/mail/settings/:page?', load: () => import('./settings/SettingsScreen') },
  ],
  // Bookmarks to the old web mail open the new one.
  legacyUrls: [{ match: /^\/webmail(?:[/?#].*)?$/, to: () => '/mail' }],
  actions: async () => (await import('./actions')).default,
  search: async () => (await import('./search')).default,
  settings: MAIL_SETTINGS,
  liveTopics: ['mail'],
  alwaysOn: () => import('./AlwaysOn'),
};

export default manifest;
