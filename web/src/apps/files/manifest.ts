// The Files section: browse, view, edit, upload and download the person's files.
// Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'files',
  title: 'files.title',
  icon: 'folder',
  // Per-person switch on the admin Features page (plugins.files).
  plugin: 'files',
  // First in the nav: Aird opens on Files (/ goes to /files/).
  nav: { order: 10, path: '/files/' },
  routes: [
    // A folder, or a file's own page (/files/Work/report.pdf), as the old UI's URLs.
    { path: '/files/:path*', load: () => import('./FilesScreen') },
    // Encrypted storage (flag e2ee; an ordinary folder name with it off).
    { path: '/files/.aird-vault/:rest*', load: () => import('./vault/VaultRoute') },
    // The full-page editor for text files.
    { path: '/edit/:path*', load: () => import('./EditScreen') },
  ],
  actions: () => import('./actions').then((module) => module.default),
  // Encrypted storage's search catch-up on every page (flag e2ee only; nothing for anyone else).
  alwaysOn: () => import('./vault/AlwaysOn'),
  // Files as references ('~/q3-report'): suggestions, peek, large view, "Let people here see it?".
  refs: () => import('./refs').then((module) => module.default),
  settings: [
    { key: 'files.view', default: 'list', scope: 'device' },
    { key: 'files.sort', default: 'name', scope: 'device' },
    { key: 'files.hidden', default: false, scope: 'device' },
    { key: 'files.wrap', default: false, scope: 'device' },
    { key: 'files.lineNumbers', default: true, scope: 'device' },
  ],
};

export default manifest;
