// Turning "Encrypt my stored mail" on and off (aird/next/mail/e2ee, docs/build-notes/e2ee-built-I.md).
//
// On: the browser makes an OpenPGP key (Curve25519, RFC 9580 v6; the older
// v4 form if the mail server refuses v6), seals the private key in the
// person's self space, signs an attestation of the public key with their
// account keys, and sends both; the server registers the public key on the
// person's Stalwart account and turns encryption at rest on with it. A key
// from an earlier time on is used again when this device can open it.
//
// Mail (apps/mail/e2ee) opens the sealed keys to read encrypted mail. The
// names below match apps/mail/e2ee/format.ts (sections don't import each
// other); web/tests/mail-e2ee.test.ts checks a key made here opens there.
import type { E2EELib } from '@kit/e2ee/lib';

export const KEY_FIELD = 'mail:pgp';
export const ATTEST_LABEL = 'mail-pgp';
export const CONFIRM_WORD = 'ENCRYPT';
/** Mail listens for this to read the switch again. */
export const CHANGED_EVENT = 'aird-mail-e2ee-changed';

export interface SwitchKey {
  readonly fp: string;
  readonly algo: string;
  readonly publicKey: string;
  readonly sealed: string;
  readonly created: number;
  readonly used: boolean;
}

export interface MailSwitch {
  readonly state: 'on' | 'off';
  readonly ready: boolean;
  readonly available: boolean;
  readonly mailbox: boolean;
  readonly address: string;
  readonly fp: string;
  readonly keyType: string;
  readonly warnings: readonly string[];
  readonly existing: boolean;
  readonly onAt: number | null;
  readonly offAt: number | null;
  readonly keys: readonly SwitchKey[];
}

type Lib = Pick<E2EELib, 'keysRequest' | 'space' | 'runMigrations' | 'signAsMe'>;

interface Made {
  readonly fp: string;
  readonly algo: 'curve25519-v6' | 'curve25519-v4';
  readonly publicKey: string;
  readonly privateKey: string;
}

/** Signs a record as this account's newest key generation, with that generation in the record. */
export type Signer = (record: Readonly<Record<string, unknown>>) => Promise<{ gen: number; sig: { ed: string; pq: string } }>;

/** lib/e2ee's signAsMe under the attestation's label. */
export function libSigner(lib: Pick<E2EELib, 'signAsMe'>): Signer {
  return (record) => {
    const { gen, sig } = lib.signAsMe(ATTEST_LABEL, (signing) => ({ ...record, gen: signing }));
    return Promise.resolve({ gen, sig });
  };
}

export function loadSwitch(lib: Pick<E2EELib, 'keysRequest'>): Promise<MailSwitch> {
  return lib.keysRequest<MailSwitch>('GET', '/api/mail/e2ee');
}

export async function makeMailKey(address: string, name: string, legacy: boolean): Promise<Made> {
  const pgp = await import('openpgp');
  const userIDs = [{ name: name || address, email: address }];
  const made = legacy
    ? await pgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs, format: 'object' })
    : await pgp.generateKey({ type: 'curve25519', userIDs, format: 'object', config: { v6Keys: true } });
  return { fp: made.publicKey.getFingerprint().toLowerCase(), algo: legacy ? 'curve25519-v4' : 'curve25519-v6', publicKey: made.publicKey.armor(), privateKey: made.privateKey.armor() };
}

function b64u(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  // Padding comes only at the end of base64.
  return (btoa(text).split('=')[0] ?? '').replaceAll('+', '-').replaceAll('/', '_');
}

async function keyHash(publicKey: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(publicKey))));
}

/** Seal, sign and send a new key (POST /api/mail/e2ee/keys). */
export async function sendKey(lib: Lib, user: string, address: string, made: Made, sign: Signer): Promise<void> {
  const sealed = await lib.space(`self:${user}`).sealJSON(KEY_FIELD, { v: 1, fp: made.fp, armored: made.privateKey });
  const base = { v: 1, user, address: address.toLowerCase(), fp: made.fp, keyHash: await keyHash(made.publicKey), at: Date.now() };
  const { gen, sig } = await sign(base);
  const record = { ...base, gen };
  await lib.keysRequest('POST', '/api/mail/e2ee/keys', { fp: made.fp, algo: made.algo, publicKey: made.publicKey, sealed, attest: { record, sig } });
}

/** A key from before that this device can open (newest first), or null. */
async function openableKey(lib: Lib, user: string, state: MailSwitch): Promise<string | null> {
  const space = lib.space(`self:${user}`);
  for (const key of [...state.keys].reverse()) {
    try {
      const opened = await space.openJSON<{ v: number; fp: string }>(KEY_FIELD, key.sealed);
      if (opened.fp === key.fp) return key.fp;
    } catch {
      // Sealed with keys from before a reset: make a new one.
    }
  }
  return null;
}

/** The server's error code: the engine error's `reason` (the body's `error`). */
export function serverCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const { reason, code } = error as { reason?: unknown; code?: unknown };
  if (typeof reason === 'string') return reason;
  return typeof code === 'string' ? code : '';
}

/** Ask for older mail to be encrypted (again): mark the mail migration to do, and run it. */
async function startExisting(lib: Lib): Promise<void> {
  await lib.keysRequest('PUT', '/api/keys/migrations/mail', { state: 'todo', progress: null });
  void lib.runMigrations().catch(() => undefined);
}

function announce(): void {
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
}

export interface TurnOnOptions {
  readonly user: string;
  readonly name: string;
  readonly existing: boolean;
  readonly sign?: Signer;
}

export async function turnOn(lib: Lib, state: MailSwitch, options: TurnOnOptions): Promise<MailSwitch> {
  const sign = options.sign ?? libSigner(lib);
  const on = (fp: string) => lib.keysRequest<MailSwitch>('POST', '/api/mail/e2ee/on', { fp, confirm: CONFIRM_WORD, existing: options.existing });
  let next: MailSwitch | null = null;
  const reuse = await openableKey(lib, options.user, state);
  if (reuse) next = await on(reuse);
  for (const legacy of [false, true]) {
    if (next) break;
    const made = await makeMailKey(state.address, options.name, legacy);
    await sendKey(lib, options.user, state.address, made, sign);
    try {
      next = await on(made.fp);
    } catch (error) {
      // The mail server refused a v6 key: try the older form once.
      if (legacy || serverCode(error) !== 'key_rejected') throw error;
    }
  }
  if (!next) throw new Error('not on');
  if (options.existing) await startExisting(lib);
  announce();
  return next;
}

export async function turnOff(lib: Lib): Promise<MailSwitch> {
  const next = await lib.keysRequest<MailSwitch>('POST', '/api/mail/e2ee/off', {});
  announce();
  return next;
}

export async function setExisting(lib: Lib, want: boolean): Promise<MailSwitch> {
  const next = await lib.keysRequest<MailSwitch>('POST', '/api/mail/e2ee/existing', { want });
  if (want) await startExisting(lib);
  return next;
}
