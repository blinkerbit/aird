// Self-signed data for sections (format §2 hsign, docs/build-notes/e2ee-built-B.md):
// signAsMe signs a record with this account's newest key generation, and
// checkSignedBy checks someone's signature against the generation it names,
// from their checked key chain. Mail uses it for the attestation on a
// published mail key ('mail-pgp'). The labels the format itself uses
// (bundle, unlock, device, epoch) are refused, so a section can't make or
// pass off one of those.
import { hverify, hsign } from '../crypto/sign';
import { person } from '../people';
import { signPub } from '../people/verify';
import type { HybridSig } from '../types';
import { currentSession, requireSession } from './session';

/** Labels the account keys sign for the format itself. */
const RESERVED = new Set(['bundle', 'bundle-next', 'unlock', 'device', 'epoch', 'admin-key']);
const LABEL = /^[a-z][a-z0-9-]{0,47}$/;

type SignedRecord = Readonly<Record<string, unknown>>;

function checkLabel(label: string): void {
  // A mistake in the calling code, not something a person can fix: a plain TypeError.
  if (!LABEL.test(label) || RESERVED.has(label)) throw new TypeError(`e2ee: ${label} is not a label sections sign with`);
}

/**
 * Sign `record` under `label` as this account (its newest generation). Pass a
 * function to put the generation into the record itself: it gets the gen
 * that signs.
 */
export function signAsMe(label: string, record: SignedRecord | ((gen: number) => SignedRecord)): { gen: number; sig: HybridSig; record: SignedRecord } {
  checkLabel(label);
  const keys = requireSession().keyring.newest();
  const signed = typeof record === 'function' ? record(keys.gen) : record;
  return { gen: keys.gen, sig: hsign(keys.sign, label, signed), record: signed };
}

/**
 * Whether `user`'s generation `gen` signed `record` under `label`. False when
 * the signature doesn't check, the generation isn't in their current key
 * chain, or their keys aren't trusted here (off, broken, or a key change not
 * accepted yet). Rejects only when their keys can't be fetched.
 */
export async function checkSignedBy(user: string, gen: number, label: string, record: unknown, sig: HybridSig | null | undefined): Promise<boolean> {
  checkLabel(label);
  if (!Number.isSafeInteger(gen) || gen < 1) return false;
  const session = currentSession();
  if (session?.user === user) {
    const keys = session.keyring.gen(gen);
    if (keys) return hverify(keys.pub, label, record, sig);
  }
  const them = await person(user);
  if (!them.trusted) return false;
  const bundle = them.bundles.find((b) => b.gen === gen);
  return bundle !== undefined && hverify(signPub(bundle), label, record, sig);
}
