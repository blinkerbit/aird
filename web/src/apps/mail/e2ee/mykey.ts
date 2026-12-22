// This person's mail keys, opened on this device: the switch's state from the
// server and every private key (sealed in their self space), kept for the
// visit. Keys stay after the switch goes off, so mail encrypted then opens.
import type { E2EELib } from '@kit/e2ee/lib';
import { getState, type MailE2EEState } from './api';
import { KEY_FIELD, type SealedMailKey } from './format';
import { readPrivateKeys, type OpenedKeys } from './pgp';

export interface MyKeys {
  readonly state: MailE2EEState;
  /** Private keys that opened, newest first. */
  readonly keys: OpenedKeys;
  /** The public key Stalwart encrypts to now, or null while the switch is off. */
  readonly current: string | null;
}

type Lib = Pick<E2EELib, 'keysRequest' | 'space'>;

const MAX_AGE_MS = 5 * 60_000;
let cached: { readonly user: string; readonly at: number; readonly keys: Promise<MyKeys> } | null = null;

/** Open what the self space holds for each key; keys that don't open are left out. */
export async function openKeys(lib: Lib, user: string, state: MailE2EEState): Promise<MyKeys> {
  const space = lib.space(`self:${user}`);
  const armored: string[] = [];
  for (const key of [...state.keys].reverse()) {
    try {
      const opened = await space.openJSON<SealedMailKey>(KEY_FIELD, key.sealed);
      if (opened.v === 1 && opened.fp === key.fp && typeof opened.armored === 'string') armored.push(opened.armored);
    } catch {
      // Sealed for keys this device doesn't have (or a key from before a reset).
    }
  }
  const current = state.state === 'on' ? (state.keys.find((key) => key.fp === state.fp)?.publicKey ?? null) : null;
  return { state, keys: await readPrivateKeys(armored), current };
}

/** The person's mail keys for this visit (asked again after five minutes, or when `fresh`). */
export function myKeys(lib: Lib, user: string, opts: { fresh?: boolean } = {}): Promise<MyKeys> {
  const now = Date.now();
  if (!opts.fresh && cached && cached.user === user && now - cached.at < MAX_AGE_MS) return cached.keys;
  const keys = getState(lib).then((state) => openKeys(lib, user, state));
  const entry = { user, at: now, keys };
  cached = entry;
  keys.catch(() => {
    if (cached === entry) cached = null;
  });
  return keys;
}

/** Forget the opened keys (the switch changed, or tests). */
export function forgetMyKeys(): void {
  cached = null;
}
