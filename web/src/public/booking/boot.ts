// What the server put on the guest page:
//   <div id="app" data-section="booking" data-view="page|type|manage|confirm|missing" data-page=… data-type=…>
// Manage and confirm tokens are only in the address: /book/manage/<token>, /book/confirm/<token>.

export type GuestView = 'page' | 'type' | 'manage' | 'confirm' | 'missing';

export interface GuestBoot {
  readonly view: GuestView;
  readonly page: string;
  readonly type: string;
  readonly token: string;
}

const VIEWS: readonly GuestView[] = ['page', 'type', 'manage', 'confirm', 'missing'];
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
const TOKEN = /^\/book\/(?:manage|confirm)\/([\w-]{6,40}\.[\w-]{32})\/?$/;

export function readBoot(root: HTMLElement | null, path: string): GuestBoot {
  const data = root?.dataset ?? {};
  const view = VIEWS.find((name) => name === data.view) ?? 'missing';
  const page = (data.page ?? '').toLowerCase();
  const type = (data.type ?? '').toLowerCase();
  const token = TOKEN.exec(path)?.[1] ?? '';
  const missing: GuestBoot = { view: 'missing', page: '', type: '', token: '' };
  if (view === 'page') return SLUG.test(page) ? { view, page, type: '', token: '' } : missing;
  if (view === 'type') return SLUG.test(page) && SLUG.test(type) ? { view, page, type, token: '' } : missing;
  if (view === 'manage' || view === 'confirm') return token ? { view, page: '', type: '', token } : missing;
  return missing;
}
