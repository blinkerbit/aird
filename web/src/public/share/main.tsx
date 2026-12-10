// Entry for the shared-link pages (built as `public-share`). The server renders
// <div id="app" data-section="share" data-view=…> on /shared/<id>,
// /shared/<id>/verify and, for guests, /p2p (aird/next/share/guest.py), and
// loads this with the shared app.css.
import { render } from 'preact';
import { currentLanguage, setLanguage } from '@lib/i18n';
import { readBoot } from './boot';
import { GuestApp } from './GuestApp';
import { registerShareIcons } from './icons';

const GUEST_SPACES = ['core', 'public-share'];

async function start(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const boot = readBoot(root, document);
  registerShareIcons();
  // Words first, so the first frame is already in the guest's language.
  await setLanguage(navigator.language.split('-')[0] ?? 'en', { spaces: GUEST_SPACES }).catch(() => undefined);
  document.documentElement.lang = currentLanguage();
  root.replaceChildren();
  render(<GuestApp boot={boot} />, root);
}

void start();
