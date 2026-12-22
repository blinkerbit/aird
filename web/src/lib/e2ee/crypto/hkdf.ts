// HKDF-SHA-256 through WebCrypto (format §1): hkdf(ikm, salt, info, 32). An
// empty salt is the RFC 5869 default (HashLen zero bytes), as in Python's
// cryptography with salt=None or b''. hkdfKey() derives straight into a
// non-extractable AES-GCM key, for keys that never need to leave WebCrypto.
import { ab } from './bytes';

const EMPTY = new Uint8Array(0);

function importIkm(ikm: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', ab(ikm), 'HKDF', false, ['deriveBits', 'deriveKey']);
}

export async function hkdf(ikm: Uint8Array, salt: Uint8Array | null, info: Uint8Array, length = 32): Promise<Uint8Array<ArrayBuffer>> {
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: ab(salt ?? EMPTY), info: ab(info) }, await importIkm(ikm), length * 8);
  return new Uint8Array(bits);
}

/** hkdf(ikm, salt, info, 32) as an AES-256-GCM CryptoKey. */
export async function hkdfKey(
  ikm: Uint8Array,
  salt: Uint8Array | null,
  info: Uint8Array,
  usages: readonly KeyUsage[] = ['encrypt', 'decrypt'],
  extractable = false,
): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: ab(salt ?? EMPTY), info: ab(info) },
    await importIkm(ikm),
    { name: 'AES-GCM', length: 256 },
    extractable,
    [...usages],
  );
}
