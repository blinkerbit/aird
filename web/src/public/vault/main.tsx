// Entry for the Encrypted storage guest page (built as `public-vault`). The
// server renders <div id="app" data-section="vault" data-share=…> on /v/<id>
// (aird/next/keys/vault_handlers.py VaultPageHandler) and loads this with the
// shared app.css. The key is in location.hash, which never reaches the server.
import { render } from 'preact';
import { currentLanguage, setLanguage } from '@lib/i18n';
import { GuestVault, shareIdOf } from './GuestVault';

const SPACES = ['core', 'public-vault'];

async function start(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;
  const shareId = shareIdOf(root, location.pathname);
  // Words first, so the first frame is already in the guest's language.
  await setLanguage(navigator.language.split('-')[0] ?? 'en', { spaces: SPACES }).catch(() => undefined);
  document.documentElement.lang = currentLanguage();
  root.replaceChildren();
  render(<GuestVault shareId={shareId} hash={location.hash} />, root);
}

void start();
