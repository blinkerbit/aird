// End-to-end encryption on every page, for people whose 'e2ee' flag is on.
// The keys section's always-on part (apps/keys/AlwaysOn) renders this only then. It hands lib/e2ee the engine's
// HTTP client and starts it; when this device still needs approving it opens
// /keys/approve once per session ("Later" there keeps encrypted things locked);
// while encryption is off it shows the gentle banner, except on the key
// screens and Profile → Security. With the admin's "require" switch on, the
// setup guide opens at sign-in instead and the banner can't be hidden.
import { useEffect, useState } from 'preact/hooks';
import type { Me } from '@contracts/wire.generated';
import type { E2EEHttp } from '@lib/e2ee/config';
import { readStored, writeStored } from '@lib/storage';
import { E2EEBanner } from './banner';
import { loadE2EE, type E2EELib } from './lib';
import { APPROVE_SHOWN, takeReturn } from './return';

/** The part of the engine the host uses (kit can't import the engine). */
export interface E2EEEngine {
  readonly http: E2EEHttp;
  watch(where: { source: string; account: string; type: string }, ids: readonly string[]): { close(): void };
}

export interface E2EEHostProps {
  readonly who: Me;
  /** Starts the e2ee worker (apps/keys/workers/keys.worker.ts), when this build has one. */
  readonly worker?: (() => Worker) | null;
  /** The current path, from the router. */
  readonly path: string;
  readonly navigate: (to: string) => void;
  readonly engine: E2EEEngine;
}

/** Per tab: the approve screen and the required guide open by themselves once. */
const REQUIRED_SHOWN = 'keys.requiredShown';

/** Paths where the banner would only repeat what the page says. */
function quietAt(path: string): boolean {
  return path === '/keys' || path.startsWith('/keys/') || path.startsWith('/profile/security');
}

/** Follow live topic 'keys' on this page's socket (an empty watch on apps/keys/source). */
export function followKeys(engine: E2EEEngine): void {
  try {
    engine.watch({ source: 'keys', account: 'me', type: 'Key' }, []).close();
  } catch {
    // No socket yet: lib/e2ee polls for grants anyway.
  }
}

/** Once per tab: true the first time, then false. */
function firstTime(key: string): boolean {
  if (readStored<boolean>(key, 'session')) return false;
  writeStored(key, true, 'session');
  return true;
}

export function E2EEHost({ who, path, navigate, engine, worker = null }: E2EEHostProps) {
  const [lib, setLib] = useState<E2EELib | null>(null);

  useEffect(() => {
    let live = true;
    // Back from signing in again to start over (./return): reopen that screen.
    const back = takeReturn();
    if (back && back !== path) navigate(back);
    loadE2EE()
      .then((loaded) => {
        loaded.configureE2EE({ http: engine.http, user: who.user.username, flags: who.flags, followTopic: () => followKeys(engine), worker });
        if (live) setLib(() => loaded);
        return loaded.startE2EE();
      })
      .catch((error: unknown) => {
        console.warn('aird e2ee: could not start', error);
      });
    return () => {
      live = false;
    };
    // Once per page: mounted after /api/me said the flag is on.
  }, []);

  const state = lib?.e2ee.state.value ?? 'disabled';
  const required = lib?.e2ee.me.value?.require === true;
  const quiet = quietAt(path);

  useEffect(() => {
    if (quiet) return;
    if ((state === 'pending' || state === 'locked') && firstTime(APPROVE_SHOWN)) navigate('/keys/approve');
    else if (state === 'off' && required && firstTime(REQUIRED_SHOWN)) navigate('/keys/setup?required=1');
  }, [state, required, quiet]);

  if (state !== 'off' || quiet) return null;
  return (
    <div class="e2ee-banner-dock">
      <E2EEBanner floating required={required} managed={who.flags['e2eeManaged'] === true} onTurnOn={() => navigate(required ? '/keys/setup?required=1' : '/keys/setup')} />
    </div>
  );
}
