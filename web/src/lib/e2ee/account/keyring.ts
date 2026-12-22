// The account keyring (format §2): every generation's three seeds, sealed
// under the account master key (AMK). The server keeps only the sealed form.
// Each generation gives an X-Wing pair (encSeed), an Ed25519 key (edSeed) and
// an ML-DSA-65 key (pqSeed); its public bundle is signed by itself and, from
// generation 2 on, by the generation before ("bundle-next").
import { aeadOpen, aeadSeal, IV_BYTES } from '../crypto/aead';
import { b64u, FormatError, fromB64u, fromUtf8, utf8 } from '../crypto/bytes';
import { canon } from '../crypto/canon';
import { hkdf } from '../crypto/hkdf';
import { kemKeyPair, type KemKeyPair } from '../crypto/kem';
import { L } from '../crypto/label';
import { randomBytes, type Rng } from '../crypto/random';
import { hsign, signPublic, type PqMode, type SignPublic, type SignSeeds } from '../crypto/sign';
import type { Bundle, SealedKeyring, SignedBundle } from '../types';

export interface GenEntry {
  readonly gen: number;
  readonly enc: string;
  readonly ed: string;
  readonly pq: string;
  readonly created: number;
}

export interface KeyringPlain {
  readonly v: 1;
  readonly user: string;
  readonly gens: readonly GenEntry[];
}

/** One generation's keys, opened. */
export interface GenKeys {
  readonly gen: number;
  readonly created: number;
  readonly kem: KemKeyPair;
  readonly sign: SignSeeds;
  readonly pub: SignPublic;
}

/** Fresh seeds for generation `gen`. */
export function newGen(gen: number, created: number, rng: Rng = randomBytes): GenEntry {
  return { gen, enc: b64u(rng(32)), ed: b64u(rng(32)), pq: b64u(rng(32)), created };
}

export function genKeys(entry: GenEntry): GenKeys {
  const sign = { ed: fromB64u(entry.ed, 32), pq: fromB64u(entry.pq, 32) };
  return { gen: entry.gen, created: entry.created, kem: kemKeyPair(fromB64u(entry.enc, 32)), sign, pub: signPublic(sign) };
}

function keyringKey(amk: Uint8Array): Promise<Uint8Array> {
  return hkdf(amk, null, L('keyring'));
}

export async function sealKeyring(amk: Uint8Array, keyring: KeyringPlain, rng: Rng = randomBytes): Promise<SealedKeyring> {
  const iv = rng(IV_BYTES);
  const ct = await aeadSeal(await keyringKey(amk), iv, utf8(canon(keyring)), L(`keyring|${keyring.user}`));
  return { v: 1, iv: b64u(iv), ct: b64u(ct) };
}

function checkKeyring(value: unknown, user: string): KeyringPlain {
  const k = value as Partial<KeyringPlain> | null;
  if (!k || k.v !== 1 || k.user !== user || !Array.isArray(k.gens) || !k.gens.length) throw new FormatError('bad keyring');
  let last = 0;
  for (const g of k.gens as readonly Partial<GenEntry>[]) {
    if (!g || typeof g.gen !== 'number' || g.gen <= last) throw new FormatError('keyring generations out of order');
    for (const seed of [g.enc, g.ed, g.pq]) fromB64u(seed, 32);
    last = g.gen;
  }
  return k as KeyringPlain;
}

/** The keyring, or OpenError when the AMK is wrong (or stale after a rotation). */
export async function openKeyring(amk: Uint8Array, sealed: SealedKeyring, user: string): Promise<KeyringPlain> {
  if (!sealed || sealed.v !== 1) throw new FormatError('bad sealed keyring');
  const plain = await aeadOpen(await keyringKey(amk), fromB64u(sealed.iv, IV_BYTES), fromB64u(sealed.ct), L(`keyring|${user}`));
  return checkKeyring(JSON.parse(fromUtf8(plain)) as unknown, user);
}

export function makeBundle(user: string, keys: GenKeys): Bundle {
  return { v: 1, user, gen: keys.gen, enc: b64u(keys.kem.publicKey), ed: b64u(keys.pub.ed), pq: b64u(keys.pub.pq), created: keys.created };
}

/** {bundle, self, prev?}: signed by its own generation and the one before. */
export function signBundle(bundle: Bundle, keys: GenKeys, previous: GenKeys | null, mode?: PqMode): SignedBundle {
  const self = hsign(keys.sign, 'bundle', bundle, mode);
  return previous ? { bundle, self, prev: hsign(previous.sign, 'bundle-next', bundle, mode) } : { bundle, self };
}

/** An opened keyring: every generation's keys, newest last. */
export class Keyring {
  readonly plain: KeyringPlain;
  readonly #keys = new Map<number, GenKeys>();

  constructor(plain: KeyringPlain) {
    this.plain = plain;
  }

  get user(): string {
    return this.plain.user;
  }

  get newestGen(): number {
    return this.plain.gens[this.plain.gens.length - 1]!.gen;
  }

  /** A generation's keys (null when the keyring doesn't have it). */
  gen(gen: number): GenKeys | null {
    const hit = this.#keys.get(gen);
    if (hit) return hit;
    const entry = this.plain.gens.find((g) => g.gen === gen);
    if (!entry) return null;
    const keys = genKeys(entry);
    this.#keys.set(gen, keys);
    return keys;
  }

  newest(): GenKeys {
    return this.gen(this.newestGen)!;
  }

  /** This keyring plus a new generation. */
  withGen(entry: GenEntry): Keyring {
    return new Keyring({ ...this.plain, gens: [...this.plain.gens, entry] });
  }
}
