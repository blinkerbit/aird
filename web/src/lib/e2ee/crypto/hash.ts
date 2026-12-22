// SHA-256, HMAC-SHA-256 and kid() (format §0). Synchronous (@noble/hashes):
// these hash small values (public keys, log entries), where WebCrypto's
// promise per call costs more than the hash.
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { ab, b64u } from './bytes';

export function sha256(data: Uint8Array): Uint8Array<ArrayBuffer> {
  return ab(nobleSha256(data));
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> {
  return ab(hmac(nobleSha256, key, data));
}

/** kid(pk) = b64u(SHA-256(pk)[0..16]): a 22-character key id. */
export function kid(publicKey: Uint8Array): string {
  return b64u(sha256(publicKey).subarray(0, 16));
}
