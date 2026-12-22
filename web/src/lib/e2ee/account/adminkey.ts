// The server's admin recovery key (format §3.2, docs/e2ee-admin-recovery.md §2).
// The admin makes it in their browser from a new offline kit (createAdminKey);
// the server keeps only the record, signed by the admin's account. Every
// device of a managed account checks it before adding its admin lock
// (acceptAdminKey): the record and its id, the admin's signature and key log,
// then this device's pin. The lock itself (adminUnlock) is an unlock wrapped
// to the key's public half and signed by the person, like any other method.
import { postAdminKey } from '../api';
import { b64u, fromB64u } from '../crypto/bytes';
import { kid } from '../crypto/hash';
import { XWING_PK_BYTES } from '../crypto/kem';
import { randomBytes, type Rng } from '../crypto/random';
import { hsign, hverify, type PqMode } from '../crypto/sign';
import { e2eeHost } from '../config';
import { E2EEError, isE2EEError } from '../errors';
import { person } from '../people';
import { factKey, logBody } from '../people/log';
import { signPub } from '../people/verify';
import { getAdminPin, putAdminPin } from '../store';
import type { AdminKey, AdminKeyRecord, MeInfo, Unlock } from '../types';
import { secretToWords } from './kit';
import type { GenKeys } from './keyring';
import { requireSession } from './session';
import { refreshState } from './start';
import { makeUnlockFor, unlockKeyPair } from './unlocks';

/** What the admin's account keys sign the record under, and the key log kind. */
export const ADMIN_KEY_LABEL = 'admin-key';

function refuse(why: string): never {
  throw new E2EEError('admin_key_refused', `e2ee: admin recovery key refused (${why})`);
}

const isCount = (value: unknown, least: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= least;

/** The record with exactly the fields the format names (what was signed and logged); a refusal when it isn't one. */
export function adminRecordOf(value: unknown): AdminKeyRecord {
  const r = value as Partial<Record<keyof AdminKeyRecord, unknown>> | null;
  if (!r || typeof r !== 'object' || r.v !== 1) refuse('not a key record');
  const { id, pub, created, by, gen } = r;
  if (typeof id !== 'string' || typeof pub !== 'string' || typeof by !== 'string' || !by || !isCount(created, 0) || !isCount(gen, 1)) refuse('not a key record');
  return { v: 1, id, pub, created, by, gen };
}

/**
 * Checks 1 to 3 of §2.3: id == kid(pub) with a 1216-byte pub; the signature,
 * both halves, against by's bundle of generation record.gen from their
 * checked key chain; and by's key log has the admin-key entry for this id
 * with body b64u(SHA-256(canon(record))). Throws E2EEError('admin_key_refused');
 * rejects otherwise only when by's keys can't be fetched.
 */
export async function checkAdminKey(key: AdminKey): Promise<AdminKeyRecord> {
  const record = adminRecordOf(key?.record);
  let pub: Uint8Array;
  try {
    pub = fromB64u(record.pub);
  } catch {
    refuse('pub is not b64u');
  }
  if (pub.length !== XWING_PK_BYTES) refuse('pub is not 1216 bytes');
  if (kid(pub) !== record.id) refuse('id is not kid(pub)');
  const signer = await person(record.by, { fresh: true });
  if (!signer.trusted) refuse(`${record.by}'s keys don't check on this device`);
  const bundle = signer.bundles.find((b) => b.gen === record.gen);
  if (!bundle) refuse(`${record.by} has no generation ${record.gen} in their current keys`);
  if (!hverify(signPub(bundle), ADMIN_KEY_LABEL, record, key.sig)) refuse('signature');
  const logged = signer.facts[factKey(ADMIN_KEY_LABEL, record.id)];
  if (!logged || logged.body !== logBody(record)) refuse(`not in ${record.by}'s key log`);
  return record;
}

/** How a key that passed checks 1 to 3 met this device's pin: first sight, the pinned key, or a newer one. */
export type AdminPinVerdict = 'new' | 'same' | 'swap';

/** Check 4 of §2.3: pin on first sight; the same id; a newer, logged key re-pins; anything else is refused. */
export async function pinAdminKey(user: string, record: AdminKeyRecord): Promise<AdminPinVerdict> {
  const pin = await getAdminPin(user);
  const next = { id: record.id, pub: record.pub, created: record.created };
  if (!pin) {
    await putAdminPin(user, next);
    return 'new';
  }
  if (pin.id === record.id) {
    if (pin.pub !== record.pub) refuse('the pinned key had another public key');
    return 'same';
  }
  if (record.created > pin.created) {
    // Signed, and in the admin's key log (check 3): a logged swap.
    await putAdminPin(user, next);
    return 'swap';
  }
  refuse(`another key than the pinned ${pin.id}, and not a newer one`);
}

/** All of §2.3 for the signed-in `user`'s device: the checked record and how it met the pin. */
export async function acceptAdminKey(user: string, key: AdminKey): Promise<{ record: AdminKeyRecord; verdict: AdminPinVerdict }> {
  const record = await checkAdminKey(key);
  return { record, verdict: await pinAdminKey(user, record) };
}

/** The key setup should lock to: the server's current one when it passes §2.3; null when there is none or it is refused (logged only). */
export async function adminKeyForSetup(user: string, me: MeInfo | null): Promise<AdminKeyRecord | null> {
  const offered = me?.adminRecovery?.key;
  if (!offered) return null;
  try {
    return (await acceptAdminKey(user, offered)).record;
  } catch (error) {
    if (!isE2EEError(error, 'admin_key_refused')) throw error;
    console.warn('aird e2ee: the admin recovery key was refused; setting up without the admin lock', error);
    return null;
  }
}

/** The admin lock (format §3.2): kind 'admin', id = the key id, the AMK wrapped to the key's pub, signed by the person's `signer`. */
export function adminUnlock(user: string, record: AdminKeyRecord, amk: Uint8Array, signer: GenKeys, now = Date.now(), rng: Rng = randomBytes, mode: PqMode = rng): Promise<Unlock> {
  return makeUnlockFor(user, { kind: 'admin', id: record.id, params: { created: now } }, fromB64u(record.pub, XWING_PK_BYTES), amk, signer, rng, mode);
}

/** The admin kit's text (docs/e2ee-admin-recovery.md §2.1). */
export function adminKitText(words: readonly string[], info: { readonly host: string; readonly id: string; readonly created: number }): string {
  const date = new Date(info.created).toISOString().slice(0, 10);
  return ['Aird admin recovery kit', `Site: ${info.host}`, `Key: ${info.id}`, `Made: ${date}`, words.join(' '), ''].join('\n');
}

/**
 * A new recovery key for this server, made here: 32 random bytes shown as 24
 * words, the key pair derived from them (the secret is wiped once it is), and
 * save(), which signs the record with this account's newest generation and
 * makes it the server's current key (POST /api/keys/admin/key, device-signed).
 * The words are shown once; the server never sees them.
 */
export async function createAdminKey(): Promise<{ words: string[]; id: string; kitText: string; save: () => Promise<void> }> {
  const { user } = requireSession();
  const secret = randomBytes(32);
  let words: string[];
  let publicKey: Uint8Array;
  try {
    words = secretToWords(secret);
    const pair = await unlockKeyPair('admin', secret);
    pair.secretKey.fill(0);
    publicKey = pair.publicKey;
  } finally {
    secret.fill(0);
  }
  const id = kid(publicKey);
  const pub = b64u(publicKey);
  const created = Date.now();
  const save = async (): Promise<void> => {
    const session = requireSession();
    if (session.user !== user) throw new E2EEError('locked');
    const keys = session.keyring.newest();
    const record: AdminKeyRecord = { v: 1, id, pub, created, by: user, gen: keys.gen };
    await postAdminKey({ record, sig: hsign(keys.sign, ADMIN_KEY_LABEL, record) });
    // This device made it: it is the key to expect from now on.
    await putAdminPin(user, { id, pub, created });
    void refreshState().catch(() => undefined);
  };
  return { words, id, kitText: adminKitText(words, { host: e2eeHost(), id, created }), save };
}
