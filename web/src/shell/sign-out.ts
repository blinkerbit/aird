// Signing out from anywhere in the app (the account menu, Profile's "Sign out"
// for this device): this device keeps nothing of the person afterwards. The
// engine's stores are wiped and the service worker forgets its cached pages;
// then the browser posts /logout as a page load, so the server's redirects
// (through Authentik's own sign-out) run as they always did.
import { getEngine, readXsrfCookie } from '@engine';
import { clearCachedPages } from './pwa';
import { me } from './state';

/** Sign out of Aird on this device. The page then unloads; nothing to await after. */
export async function signOut(): Promise<void> {
  try {
    await getEngine().wipe();
  } catch {
    // No engine started, or the wipe failed: sign out anyway; the server ends the session.
  }
  clearCachedPages();
  // End-to-end keys on this device go too (lib/e2ee runs only with its flag on).
  if (me.value?.flags['e2ee'] === true) await import('@lib/e2ee').then((e2ee) => e2ee.signOutClear()).catch(() => undefined);
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/logout';
  form.hidden = true;
  const xsrf = document.createElement('input');
  xsrf.type = 'hidden';
  xsrf.name = '_xsrf';
  xsrf.value = readXsrfCookie();
  form.append(xsrf);
  document.body.append(form);
  form.submit();
}
