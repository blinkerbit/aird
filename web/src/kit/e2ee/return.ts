// Coming back to a key screen after signing in again: starting over needs a
// fresh sign-in (the server allows a reset only within 10 minutes of one), so
// the approve screen signs out and asks the shell's E2EE host (./host) to
// open it again once the person is back. Kept for this tab only.
import { readStored, removeStored, writeStored } from '@lib/storage';

const RETURN_KEY = 'keys.afterSignIn';
/** Set once the approve screen has opened by itself in this tab (./host). */
export const APPROVE_SHOWN = 'keys.approveShown';

/** Before signing out: open `path` (a /keys/ screen) after the next sign-in in this tab. */
export function returnAfterSignIn(path: string): void {
  writeStored(RETURN_KEY, path, 'session');
}

/** After signing in: the key screen to go back to, once, or null. */
export function takeReturn(): string | null {
  const path = readStored<string>(RETURN_KEY, 'session');
  if (path === undefined) return null;
  removeStored(RETURN_KEY, 'session');
  if (typeof path !== 'string' || !path.startsWith('/keys/')) return null;
  // The approve screen shouldn't open a second time by itself.
  writeStored(APPROVE_SHOWN, true, 'session');
  return path;
}
