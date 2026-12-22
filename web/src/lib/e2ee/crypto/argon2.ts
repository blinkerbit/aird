// Argon2id (format §1, §3): the passphrase unlock and the locked kit. Runs
// hash-wasm; lib/e2ee calls it through the worker (../worker-client.ts) so a
// 64 MiB, three-pass hash never stalls the page.
import { argon2id as hashWasmArgon2id } from 'hash-wasm';
import { ab, FormatError, utf8 } from './bytes';

export interface Argon2Params {
  /** Memory in KiB. */
  readonly m: number;
  /** Passes. */
  readonly t: number;
  /** Lanes. */
  readonly p: number;
}

/** The format's parameters: 64 MiB, 3 passes, 1 lane. */
export const ARGON2_PARAMS: Argon2Params = { m: 65536, t: 3, p: 1 };
export const ARGON2_SALT_BYTES = 16;

/** Bounds a served `params` must keep, so a bad server can't make the hash free or endless. */
export function checkArgon2Params(params: unknown, allowWeak = false): Argon2Params {
  const p = params as Partial<Argon2Params> | null;
  const ok = (n: unknown, min: number, max: number) => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
  if (!p || !ok(p.m, allowWeak ? 8 : 19456, 1 << 21) || !ok(p.t, 1, 16) || !ok(p.p, 1, 8)) throw new FormatError('bad Argon2 parameters');
  return { m: p.m!, t: p.t!, p: p.p! };
}

/** The passphrase as Argon2 input: NFKC, then UTF-8. */
export function passphraseBytes(passphrase: string): Uint8Array<ArrayBuffer> {
  return utf8(passphrase.normalize('NFKC'));
}

/** Argon2id(password, salt, m, t, p) → 32 bytes, in this thread. */
export async function argon2idHere(password: Uint8Array, salt: Uint8Array, params: Argon2Params): Promise<Uint8Array<ArrayBuffer>> {
  const out = await hashWasmArgon2id({
    password,
    salt,
    parallelism: params.p,
    iterations: params.t,
    memorySize: params.m,
    hashLength: 32,
    outputType: 'binary',
  });
  return ab(out);
}
