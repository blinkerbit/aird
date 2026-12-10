// The contacts section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'contacts',
  title: 'contacts.title',
  icon: 'contact',
  plugin: 'contacts',
  nav: { order: 40, path: '/contacts' },
  routes: [{ path: '/contacts', load: () => import('./ContactsScreen') }],
  actions: async () => (await import('./actions')).default,
  search: async () => (await import('./search')).default,
  settings: [
    // Sort and group the list by first or last name.
    { key: 'contacts.sort', default: 'first', scope: 'account' },
    // The book the list opens on (null: all contacts).
    { key: 'contacts.book', default: null, scope: 'device' },
    // The Trusted senders book of each JMAP account: { [accountId]: bookId }.
    { key: 'contacts.trustedBooks', default: {}, scope: 'account' },
  ],
  liveTopics: ['mail'],
};

export default manifest;
