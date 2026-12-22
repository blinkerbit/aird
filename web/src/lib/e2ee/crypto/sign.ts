// Signatures (format §1.1). hsign: Ed25519 and ML-DSA-65 over the same
// m = L(label) || 0x00 || canon(obj); hverify passes only if both halves do.
// dsign/dverify: the Ed25519 half alone, for per-message and other frequent
// device signatures.
import { ed25519 } from '@noble/curves/ed25519.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ab, b64u, concat, FormatError, fromB64u } from './bytes';
import { canonBytes } from './canon';
import { L } from './label';
import { randomBytes, type Rng } from './random';
import type { HybridSig } from '../types';

export const ED_PK_BYTES = 32;
export const ED_SIG_BYTES = 64;
export const PQ_PK_BYTES = 1952;
export const PQ_SIG_BYTES = 3309;

/** A signing key: two 32-byte seeds. */
export interface SignSeeds {
  readonly ed: Uint8Array;
  readonly pq: Uint8Array;
}

export interface SignPublic {
  readonly ed: Uint8Array;
  readonly pq: Uint8Array;
}

interface PqPair {
  readonly secretKey: Uint8Array;
  readonly publicKey: Uint8Array<ArrayBuffer>;
}

/** ML-DSA key generation costs a few ms: keep the last few pairs by seed. */
const pqCache = new Map<string, PqPair>();
const PQ_CACHE_MAX = 8;

function pqPair(seed: Uint8Array): PqPair {
  if (seed.length !== 32) throw new FormatError('ML-DSA seed must be 32 bytes');
  const id = b64u(seed);
  const hit = pqCache.get(id);
  if (hit) return hit;
  const pair = ml_dsa65.keygen(Uint8Array.from(seed));
  const value = { secretKey: pair.secretKey, publicKey: ab(pair.publicKey) };
  if (pqCache.size >= PQ_CACHE_MAX) pqCache.delete(pqCache.keys().next().value as string);
  pqCache.set(id, value);
  return value;
}

/** Forget cached ML-DSA secret keys (sign-out). */
export function clearSignCache(): void {
  for (const pair of pqCache.values()) pair.secretKey.fill(0);
  pqCache.clear();
}

/** Forget one cached ML-DSA secret key (keys this device used once, such as an account opened for recovery). */
export function forgetSignKey(pqSeed: Uint8Array): void {
  if (pqSeed.length !== 32) return;
  const id = b64u(pqSeed);
  pqCache.get(id)?.secretKey.fill(0);
  pqCache.delete(id);
}

export function edPublic(seed: Uint8Array): Uint8Array<ArrayBuffer> {
  if (seed.length !== 32) throw new FormatError('Ed25519 seed must be 32 bytes');
  return ab(ed25519.getPublicKey(Uint8Array.from(seed)));
}

export function pqPublic(seed: Uint8Array): Uint8Array<ArrayBuffer> {
  return pqPair(seed).publicKey;
}

export function signPublic(seeds: SignSeeds): SignPublic {
  return { ed: edPublic(seeds.ed), pq: pqPublic(seeds.pq) };
}

/** m = L(label) || 0x00 || canon(obj). */
export function signedMessage(label: string, obj: unknown): Uint8Array<ArrayBuffer> {
  return concat(L(label), new Uint8Array([0]), canonBytes(obj));
}

/**
 * How ML-DSA signs: fresh randomness (hedged, the default), or 'deterministic'
 * (FIPS 204's deterministic variant, used by the test vectors so other
 * implementations can reproduce the exact bytes).
 */
export type PqMode = Rng | 'deterministic';

export function hsign(seeds: SignSeeds, label: string, obj: unknown, mode: PqMode = randomBytes): HybridSig {
  const m = signedMessage(label, obj);
  const ed = ed25519.sign(m, Uint8Array.from(seeds.ed));
  const extraEntropy = mode === 'deterministic' ? false : Uint8Array.from(mode(32));
  const pq = ml_dsa65.sign(m, pqPair(seeds.pq).secretKey, { extraEntropy });
  return { ed: b64u(ed), pq: b64u(pq) };
}

function edOk(sig: Uint8Array, m: Uint8Array, pk: Uint8Array): boolean {
  try {
    return sig.length === ED_SIG_BYTES && pk.length === ED_PK_BYTES && ed25519.verify(sig, m, pk);
  } catch {
    return false;
  }
}

function pqOk(sig: Uint8Array, m: Uint8Array, pk: Uint8Array): boolean {
  try {
    return sig.length === PQ_SIG_BYTES && pk.length === PQ_PK_BYTES && ml_dsa65.verify(sig, m, pk);
  } catch {
    return false;
  }
}

function bytesOrNull(text: unknown): Uint8Array | null {
  try {
    return fromB64u(text);
  } catch {
    return null;
  }
}

/** True only when both halves verify over the same message. */
export function hverify(pub: SignPublic, label: string, obj: unknown, sig: HybridSig | null | undefined): boolean {
  if (!sig || typeof sig !== 'object') return false;
  const ed = bytesOrNull(sig.ed);
  const pq = bytesOrNull(sig.pq);
  if (!ed || !pq) return false;
  let m: Uint8Array;
  try {
    m = signedMessage(label, obj);
  } catch {
    return false;
  }
  return edOk(ed, m, pub.ed) && pqOk(pq, m, pub.pq);
}

/** The Ed25519 half only: b64u of the 64-byte signature over L(label) || 0x00 || canon(obj). */
export function dsign(edSeed: Uint8Array, label: string, obj: unknown): string {
  return b64u(ed25519.sign(signedMessage(label, obj), Uint8Array.from(edSeed)));
}

export function dverify(edPub: Uint8Array, label: string, obj: unknown, sig: string | null | undefined): boolean {
  const bytes = bytesOrNull(sig);
  if (!bytes) return false;
  try {
    return edOk(bytes, signedMessage(label, obj), edPub);
  } catch {
    return false;
  }
}

/** Ed25519 over raw bytes (chat messages sign L('msg|…') itself, format §6.2). */
export function edSignRaw(edSeed: Uint8Array, message: Uint8Array): string {
  return b64u(ed25519.sign(message, Uint8Array.from(edSeed)));
}

export function edVerifyRaw(edPub: Uint8Array, message: Uint8Array, sig: string | null | undefined): boolean {
  const bytes = bytesOrNull(sig);
  return bytes ? edOk(bytes, message, edPub) : false;
}
