// X-Wing key pairs and wrap/unwrap (format §1.2): one secret sealed for one
// public key, bound to a context string so a wrap made for one space, person
// or unlock method can't be replayed as another.
import { XWing } from '@noble/post-quantum/hybrid.js';
import { ab, b64u, FormatError, fromB64u } from './bytes';
import { aeadOpen, aeadSeal, IV_BYTES } from './aead';
import { kid } from './hash';
import { hkdf } from './hkdf';
import { L } from './label';
import { randomBytes, type Rng } from './random';
import type { Wrap } from '../types';

export const XWING_PK_BYTES = 1216;
export const XWING_CT_BYTES = 1120;
export const SEED_BYTES = 32;
/** Randomness one X-Wing encapsulation takes (ML-KEM 32 + X25519 32). */
export const KEM_RAND_BYTES = 64;

export interface KemKeyPair {
  /** The 32-byte seed (X-Wing's secret key). */
  readonly secretKey: Uint8Array<ArrayBuffer>;
  readonly publicKey: Uint8Array<ArrayBuffer>;
}

/** XWing.keygen(seed). */
export function kemKeyPair(seed: Uint8Array): KemKeyPair {
  if (seed.length !== SEED_BYTES) throw new FormatError('X-Wing seed must be 32 bytes');
  const pair = XWing.keygen(Uint8Array.from(seed));
  return { secretKey: Uint8Array.from(seed), publicKey: ab(pair.publicKey) };
}

/** The randomness a wrap uses, for vectors (normally fresh). */
export interface WrapRandom {
  readonly kem: Uint8Array;
  readonly iv: Uint8Array;
}

/** wrap(pk, secret, ctx). */
export async function wrap(publicKey: Uint8Array, secret: Uint8Array, ctx: string, rng: Rng | WrapRandom = randomBytes): Promise<Wrap> {
  if (publicKey.length !== XWING_PK_BYTES) throw new FormatError('X-Wing public key must be 1216 bytes');
  const rand = typeof rng === 'function' ? { kem: rng(KEM_RAND_BYTES), iv: rng(IV_BYTES) } : rng;
  const { cipherText, sharedSecret } = XWing.encapsulate(publicKey, Uint8Array.from(rand.kem));
  const label = L(`wrap|${ctx}`);
  const key = await hkdf(sharedSecret, null, label);
  sharedSecret.fill(0);
  const sealed = await aeadSeal(key, rand.iv, secret, label);
  key.fill(0);
  return { v: 1, kid: kid(publicKey), kem: b64u(cipherText), iv: b64u(rand.iv), w: b64u(sealed) };
}

/** The wrap's shape, checked (sizes, version). */
export function checkWrap(value: unknown): Wrap {
  const w = value as Partial<Wrap> | null;
  if (!w || typeof w !== 'object' || w.v !== 1 || typeof w.kid !== 'string' || typeof w.kem !== 'string' || typeof w.iv !== 'string' || typeof w.w !== 'string') {
    throw new FormatError('not a wrap');
  }
  fromB64u(w.kem, XWING_CT_BYTES);
  fromB64u(w.iv, IV_BYTES);
  return w as Wrap;
}

/** unwrap(sk, wrapObj, ctx): the secret, or OpenError (wrong key or context). */
export async function unwrap(secretKey: Uint8Array, wrapped: Wrap, ctx: string): Promise<Uint8Array<ArrayBuffer>> {
  const w = checkWrap(wrapped);
  const sharedSecret = XWing.decapsulate(fromB64u(w.kem, XWING_CT_BYTES), Uint8Array.from(secretKey));
  const label = L(`wrap|${ctx}`);
  const key = await hkdf(sharedSecret, null, label);
  sharedSecret.fill(0);
  try {
    return await aeadOpen(key, fromB64u(w.iv, IV_BYTES), fromB64u(w.w), label);
  } finally {
    key.fill(0);
  }
}
