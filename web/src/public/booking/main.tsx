// Entry for the guest booking pages (built as `public-booking`). The server
// renders <div id="app" data-section="booking" data-view=…> on /book/… and
// loads this with the shared app.css.
import { render } from 'preact';
import { currentLanguage, setLanguage } from '@lib/i18n';
import { readBoot } from './boot';
import { GuestApp } from './GuestApp';

async function start(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const boot = readBoot(root, globalThis.location.pathname);
  // Words first, so the first frame is already in the guest's language.
  await setLanguage(navigator.language.split('-')[0] ?? 'en').catch(() => undefined);
  document.documentElement.lang = currentLanguage();
  root.replaceChildren();
  render(<GuestApp boot={boot} />, root);
}

void start();
