// Admin: settings, people, invites, mailboxes, plugins, the audit log, shares,
// paths and access policies. No nav item: the account menu opens it for admins.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'admin',
  title: 'admin.title',
  icon: 'shield',
  plugin: null,
  routes: [
    // /admin, /admin/<page> (old addresses: /admin/users, /admin/plugins?p=<id>, …)
    { path: '/admin/:page?', load: () => import('./AdminScreen') },
    // /admin/users/create, /admin/users/edit/<id>, /admin/ldap/create, /admin/ldap/edit/<id>
    { path: '/admin/:page/:action/:id?', load: () => import('./AdminScreen') },
  ],
};

export default manifest;
