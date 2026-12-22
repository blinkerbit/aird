// Unlock methods (format §3): each is an X-Wing pair derived from a secret the
// person holds (the recovery kit, a passphrase, a passkey's PRF output). The
// server keeps the public key and a wrap of the AMK, so any device can re-wrap
// a new AMK for every method without knowing the secrets.
import { b64u, fromB64u } from '../crypto/bytes';
import { hkdf } from '../crypto/hkdf';
import { kemKeyPair, unwrap, wrap, type KemKeyPair } from '../crypto/kem';
import { L } from '../crypto/label';
import { randomBytes, type Rng } from '../crypto/random';
import { hsign, hverify, type PqMode } from '../crypto/sign';
import type { Unlock, UnlockKind } from '../types';
import type { GenKeys, Keyring } from './keyring';

/** seed = hkdf(secretBytes, '', L('unlock|' + kind)) → XWing.keygen(seed). */
export async function unlockKeyPair(kind: UnlockKind, secret: Uint8Array): Promise<KemKeyPair> {
  return kemKeyPair(await hkdf(secret, null, L(`unlock|${kind}`)));
}

export const amkContext = (user: string, kind: string, id: string): string => `amk|${user}|${kind}|${id}`;

/** What an unlock's `sig` covers: everything but the wrap (which changes at each rotation). */
export function unlockSigned(user: string, unlock: Pick<Unlock, 'kind' | 'id' | 'params' | 'pub'>) {
  return { v: 1, user, kind: unlock.kind, id: unlock.id, params: unlock.params, pub: unlock.pub };
}

/** Whether one of the keyring's generations signed this unlock. */
export function unlockSigOk(user: string, unlock: Unlock, keyring: Keyring): boolean {
  if (!unlock.sig) return false;
  const signed = unlockSigned(user, unlock);
  return keyring.plain.gens.some((g) => hverify(keyring.gen(g.gen)!.pub, 'unlock', signed, unlock.sig));
}

export interface UnlockMethod {
  readonly kind: UnlockKind;
  readonly id: string;
  readonly params: Readonly<Record<string, unknown>>;
}

/**
 * The unlock record for a method whose public key is given, its AMK wrap made
 * for it, signed by `signer`. The admin lock (format §3.2) is made this way:
 * it is wrapped to the server's recovery key, whose secret only the admin's kit holds.
 */
export async function makeUnlockFor(
  user: string,
  method: UnlockMethod,
  publicKey: Uint8Array,
  amk: Uint8Array,
  signer: GenKeys,
  rng: Rng = randomBytes,
  mode: PqMode = rng,
): Promise<Unlock> {
  const pub = b64u(publicKey);
  const sig = hsign(signer.sign, 'unlock', unlockSigned(user, { ...method, pub }), mode);
  return {
    v: 1,
    kind: method.kind,
    id: method.id,
    params: method.params,
    pub,
    wrap: await wrap(publicKey, amk, amkContext(user, method.kind, method.id), rng),
    sig,
  };
}

/** The unlock record for a method, its key pair derived from the person's `secret`, signed by `signer`. */
export async function makeUnlock(
  user: string,
  method: UnlockMethod,
  secret: Uint8Array,
  amk: Uint8Array,
  signer: GenKeys,
  rng: Rng = randomBytes,
  mode: PqMode = rng,
): Promise<Unlock> {
  const pair = await unlockKeyPair(method.kind, secret);
  pair.secretKey.fill(0);
  return makeUnlockFor(user, method, pair.publicKey, amk, signer, rng, mode);
}

/**
 * The same method with its wrap made again for a new AMK (rotation, format
 * §3.1). Only the public key is needed, so it works for every kind, the admin lock too.
 */
export async function rewrapUnlock(user: string, unlock: Unlock, amk: Uint8Array, rng: Rng = randomBytes): Promise<Unlock> {
  const pub = fromB64u(unlock.pub);
  return { ...unlock, wrap: await wrap(pub, amk, amkContext(user, unlock.kind, unlock.id), rng) };
}

/** The AMK from an unlock record and the person's secret (OpenError when it's the wrong secret). */
export async function openUnlock(user: string, unlock: Unlock, secret: Uint8Array): Promise<Uint8Array> {
  const pair = await unlockKeyPair(unlock.kind, secret);
  return unwrap(pair.secretKey, unlock.wrap, amkContext(user, unlock.kind, unlock.id));
}
