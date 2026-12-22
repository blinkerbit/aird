// lib/e2ee for mail, loaded only when there is encrypted mail to open, a key
// to make or a message to encrypt. Waits a little for this page's keys to
// start (the keys section's always-on part starts them) before giving up.
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { useMe } from '@shell';

/** How long to wait for the page's keys before mail shows as locked. */
const SETTLE_MS = 8_000;
let settling: Promise<void> | null = null;

/** The e2ee flag, as /api/me says (nothing here runs without it). */
export function e2eeFlag(): boolean {
  return useMe()?.flags['e2ee'] === true;
}

/** The signed-in person's username ('' before /api/me). */
export function myUser(): string {
  return useMe()?.user.username ?? '';
}

function settle(lib: E2EELib): Promise<void> {
  settling ??= new Promise<void>((done) => {
    let stop: (() => void) | null = null;
    const finish = () => {
      clearTimeout(timer);
      queueMicrotask(() => stop?.());
      done();
    };
    const timer = setTimeout(finish, SETTLE_MS);
    stop = lib.e2ee.state.subscribe((state) => {
      if (state !== 'disabled') finish();
    });
  });
  return settling;
}

/** lib/e2ee once started; null with the flag off or when it won't load. */
export async function settledLib(): Promise<E2EELib | null> {
  if (!e2eeFlag()) return null;
  let lib: E2EELib;
  try {
    lib = await loadE2EE();
  } catch {
    return null;
  }
  if (lib.e2ee.state.value === 'disabled') await settle(lib);
  return lib;
}

/** lib/e2ee when this device holds keys; null otherwise. */
export async function keysOn(): Promise<E2EELib | null> {
  const lib = await settledLib();
  return lib?.e2ee.state.value === 'on' ? lib : null;
}
