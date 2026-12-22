// Encrypted storage's part of every page, for people whose 'e2ee' flag is on:
// the background walk that brings this device's search up to date (./catchup),
// so files uploaded on another device are found here too. Nothing loads for
// anyone else, and the walk's code loads only once the page has settled.
import { useEffect } from 'preact/hooks';
import { useMe } from '@shell';

/** After the first screen, before the walk's code loads (the walk then waits for an idle moment). */
const LOAD_AFTER_MS = 15_000;

export default function VaultAlwaysOn() {
  const on = useMe()?.flags['e2ee'] === true;
  useEffect(() => {
    if (!on) return undefined;
    let stop: (() => void) | null = null;
    let live = true;
    const timer = setTimeout(() => {
      import('./catchup').then(
        (walk) => {
          if (!live) return;
          walk.startVaultCatchUp({ settleMs: 0 });
          stop = walk.stopVaultCatchUp;
        },
        () => undefined,
      );
    }, LOAD_AFTER_MS);
    return () => {
      live = false;
      clearTimeout(timer);
      stop?.();
    };
  }, [on]);
  return null;
}
