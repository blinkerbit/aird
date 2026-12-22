// Other Aird people's mail keys, for encrypting to them before sending.
// /api/mail/e2ee/lookup gives each key with its owner's attestation; it is
// used only when it checks out here:
//   - the record names this address, its owner and the key's fingerprint, and
//     keyHash is SHA-256 of the key as served;
//   - lib/e2ee's checkSignedBy says the owner signed it with the generation
//     the record names: the owner is trusted on this device (encryption on,
//     their key log checks, no key change waiting) and both halves of the
//     signature verify against that generation;
//   - the key reads as an OpenPGP public key with that fingerprint.
// Answers are kept a minute; when asking again fails, the last answer stands.
import type { E2EELib } from '@kit/e2ee/lib';
import { lookup, type PublishedKey } from './api';
import { ATTEST_LABEL } from './format';
import { fingerprintOf } from './pgp';

export interface RecipientKey {
  readonly address: string;
  readonly user: string;
  readonly fp: string;
  readonly publicKey: string;
}

/** The part of lib/e2ee a check needs (passed in so tests can use another browser's copy). */
export type Checker = Pick<E2EELib, 'checkSignedBy'>;

const TTL_MS = 60_000;
const PER_CALL = 50;
const cache = new Map<string, { readonly at: number; readonly key: RecipientKey | null }>();

function b64u(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  // Padding comes only at the end of base64.
  return (btoa(text).split('=')[0] ?? '').replaceAll('+', '-').replaceAll('/', '_');
}

export async function keyHash(publicKey: string): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(publicKey))));
}

/** Whether a published key is what its owner signed (see the top of this file). */
export async function checkPublished(entry: PublishedKey, address: string, checker: Checker): Promise<boolean> {
  const record = entry.attest?.record;
  if (!record || record.v !== 1 || entry.address !== address || record.address !== address) return false;
  if (record.user !== entry.user || record.fp !== entry.fp) return false;
  if (record.keyHash !== (await keyHash(entry.publicKey))) return false;
  if (!(await checker.checkSignedBy(entry.user, record.gen, ATTEST_LABEL, record, entry.attest.sig))) return false;
  return (await fingerprintOf(entry.publicKey)) === entry.fp;
}

/**
 * Checked keys for `addresses` (lower case): a key, or null for an address
 * without one. Rejects when the server can't be asked and nothing is known.
 */
export async function recipientKeys(lib: Pick<E2EELib, 'keysRequest' | 'checkSignedBy'>, addresses: readonly string[], checker: Checker = lib): Promise<ReadonlyMap<string, RecipientKey | null>> {
  const now = Date.now();
  const wanted = [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(Boolean))];
  const stale = wanted.filter((address) => {
    const hit = cache.get(address);
    return !hit || now - hit.at > TTL_MS;
  });
  if (stale.length) {
    try {
      await refresh(lib, stale, checker, now);
    } catch (error) {
      if (stale.some((address) => !cache.has(address))) throw error;
    }
  }
  return new Map(wanted.map((address) => [address, cache.get(address)?.key ?? null]));
}

/** Ask the server about `addresses` and keep what checks out (null for the rest). */
async function refresh(lib: Pick<E2EELib, 'keysRequest'>, addresses: readonly string[], check: Checker, now: number): Promise<void> {
  for (let at = 0; at < addresses.length; at += PER_CALL) {
    const batch = addresses.slice(at, at + PER_CALL);
    const published = await lookup(lib, batch);
    for (const address of batch) {
      const entry = published.find((item) => item.address === address);
      const ok = entry ? await checkPublished(entry, address, check).catch(() => false) : false;
      cache.set(address, { at: now, key: entry && ok ? { address, user: entry.user, fp: entry.fp, publicKey: entry.publicKey } : null });
    }
  }
}

/** Tests, and a key change accepted: ask again. */
export function forgetRecipients(): void {
  cache.clear();
}
