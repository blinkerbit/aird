// On every page, for people whose 'e2ee' flag is on: kit/e2ee/host starts
// lib/e2ee with this page's engine, opens /keys/approve once per tab for a
// device that needs approving, and shows the "Turn on" banner while it's off.
// When this device is removed (from another device, or by signing out and
// coming straight back), /keys/approve opens once for that removal and says so.
// The shell loads this only when /api/me says the flag isn't off (manifest
// `flag`); the check below also keeps it idle if the flag isn't reported.
import { useEffect, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso/router';
import { loadStrings } from '@lib/i18n';
import { readStored, writeStored } from '@lib/storage';
import { getEngine } from '@engine';
import { E2EEHost } from '@kit/e2ee/host';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { navigate, useMe, workerUrl } from '@shell';

/** Per tab: the removal (its time) the removed screen was opened for. */
export const REMOVED_SHOWN = 'keys.removedShown';

/** The e2ee worker (./workers/keys.worker.ts), or null when this build serves none. */
export function keysWorker(): (() => Worker) | null {
  const url = workerUrl('keys');
  return url ? () => new Worker(url, { type: 'module', name: 'keys' }) : null;
}

export default function KeysAlwaysOn() {
  const who = useMe();
  const { path } = useLocation();
  const on = who?.flags['e2ee'] === true;
  // The keys catalog is lazy (lib/i18n LAZY), so nobody without the flag downloads it.
  const [strings, setStrings] = useState(false);
  useEffect(() => {
    if (on) void loadStrings('keys').then(() => setStrings(true), () => setStrings(true));
  }, [on]);
  if (!on || !strings) return null;
  return (
    <>
      <E2EEHost who={who} path={path} navigate={navigate} engine={getEngine()} worker={keysWorker()} />
      <RemovedWatch path={path} />
    </>
  );
}

/** This device was removed: open the screen that says so, once per removal (not over the key screens). */
function RemovedWatch({ path }: Readonly<{ path: string }>) {
  const [lib, setLib] = useState<E2EELib | null>(null);
  useEffect(() => {
    loadE2EE().then(
      (loaded) => setLib(() => loaded),
      () => undefined,
    );
  }, []);
  const at = lib?.e2ee.removed.value?.at ?? null;
  useEffect(() => {
    if (at === null || readStored<number>(REMOVED_SHOWN, 'session') === at) return;
    writeStored(REMOVED_SHOWN, at, 'session');
    // On a key screen already: that screen says it (and "Later" there isn't undone).
    if (!path.startsWith('/keys/')) navigate('/keys/approve');
  }, [at, path]);
  return null;
}
