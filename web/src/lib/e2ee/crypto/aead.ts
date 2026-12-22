// AES-256-GCM through WebCrypto (format §1): key 32, iv 12, tag 16 appended to
// the ciphertext. Keys come as raw bytes (imported for the one call) or as
// CryptoKeys (the long-lived, non-extractable ones kept on the device).
import { ab, FormatError } from './bytes';

export const IV_BYTES = 12;
export const TAG_BYTES = 16;
export const KEY_BYTES = 32;

export type AeadKey = Uint8Array | CryptoKey;

export class OpenError extends Error {
  readonly code = 'open_failed';
  constructor(message = 'e2ee: could not open (wrong key, context or tampered data)') {
    super(message);
    this.name = 'OpenError';
  }
}

/** A raw 32-byte key as a WebCrypto AES-GCM key. */
export function importAesKey(raw: Uint8Array, usages: readonly KeyUsage[] = ['encrypt', 'decrypt'], extractable = false): Promise<CryptoKey> {
  if (raw.length !== KEY_BYTES) throw new FormatError('AES key must be 32 bytes');
  return crypto.subtle.importKey('raw', ab(raw), { name: 'AES-GCM' }, extractable, [...usages]);
}

function asKey(key: AeadKey, usage: KeyUsage): Promise<CryptoKey> {
  return key instanceof Uint8Array ? importAesKey(key, [usage]) : Promise.resolve(key);
}

function checkIv(iv: Uint8Array): void {
  if (iv.length !== IV_BYTES) throw new FormatError('iv must be 12 bytes');
}

/** aead(key, iv, plaintext, aad): ciphertext with the 16-byte tag appended. */
export async function aeadSeal(key: AeadKey, iv: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  checkIv(iv);
  const out = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ab(iv), additionalData: ab(aad), tagLength: 128 }, await asKey(key, 'encrypt'), ab(plaintext));
  return new Uint8Array(out);
}

/** The plaintext, or OpenError when the key, iv, aad or bytes don't match. */
export async function aeadOpen(key: AeadKey, iv: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  checkIv(iv);
  if (sealed.length < TAG_BYTES) throw new OpenError('e2ee: sealed value is too short');
  const cryptoKey = await asKey(key, 'decrypt');
  try {
    const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ab(iv), additionalData: ab(aad), tagLength: 128 }, cryptoKey, ab(sealed));
    return new Uint8Array(out);
  } catch {
    throw new OpenError();
  }
}
