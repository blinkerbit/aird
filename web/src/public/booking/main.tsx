// Entry for the guest booking pages (built as `public-booking`). The server
// renders <div id="app" data-section="booking" data-view=…> on /book/… and
// loads this with the shared app.css.
import { render } from 'preact';
import { currentLanguage, setLanguage } from '@lib/i18n';
import { readBoot } from './boot';
import { GuestApp } from './GuestApp';

const GUEST_SPACES = ['core', 'public-booking'];

async function start(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const boot = readBoot(root, globalThis.location.pathname);
  // Words first, so the first frame is already in the guest's language; only
  // the kit's and this page's catalogs, not every section's.
  await setLanguage(navigator.language.split('-')[0] ?? 'en', { spaces: GUEST_SPACES }).catch(() => undefined);
  document.documentElement.lang = currentLanguage();
  root.replaceChildren();
  render(<GuestApp boot={boot} />, root);
}

void start();
