// encryptFile (docs/e2ee-api.md §2.4): the object of format §7.1 made on
// demand, slice by slice, for the ranged uploader. AES-GCM is deterministic
// for a fixed key and nonce, so a slice asked for twice gives the same bytes.
import { aeadSeal, importAesKey, IV_BYTES } from '../crypto/aead';
import { randomBytes, type Rng } from '../crypto/random';
import type { EncryptedFile } from '../types';
import { buildHeader, cipherSizeOf, fileKeyAad, HEADER_BYTES, SEG, segmentNonce, TAG } from './format';

export interface EncryptOptions {
  /** Tests and vectors only. */
  readonly rng?: Rng;
  readonly segmentSize?: number;
}

export function encryptFile(src: Blob, containerKey: CryptoKey, options: EncryptOptions = {}): EncryptedFile {
  const rng = options.rng ?? randomBytes;
  const S = options.segmentSize ?? SEG;
  const plain = src.size;
  const count = Math.max(1, Math.ceil(plain / S));
  const size = cipherSizeOf(plain, S);

  const ready = (async () => {
    const fileId = rng(16);
    const prefix = rng(7);
    const keyIv = rng(IV_BYTES);
    const raw = rng(32);
    const wrappedKey = await aeadSeal(containerKey, keyIv, raw, fileKeyAad(fileId));
    const header = buildHeader({ segmentSize: S, fileId, prefix, keyIv, wrappedKey });
    const segmentKey = await importAesKey(raw, ['encrypt']);
    // Extractable, so one file can be shared on its own (format §7.4).
    const fileKey = await importAesKey(raw, ['encrypt', 'decrypt'], true);
    raw.fill(0);
    return { header, prefix, segmentKey, fileKey };
  })();

  const cache = new Map<number, Promise<Uint8Array>>();
  const segment = (index: number): Promise<Uint8Array> => {
    const hit = cache.get(index);
    if (hit) return hit;
    const made = (async () => {
      const { header, prefix, segmentKey } = await ready;
      const bytes = new Uint8Array(await src.slice(index * S, Math.min(plain, (index + 1) * S)).arrayBuffer());
      return aeadSeal(segmentKey, segmentNonce(prefix, index, index === count - 1), bytes, header);
    })();
    cache.set(index, made);
    if (cache.size > 4) cache.delete(cache.keys().next().value as number);
    return made;
  };

  async function slice(start: number, end: number): Promise<Uint8Array> {
    const from = Math.max(0, Math.min(size, Math.floor(start)));
    const to = Math.max(from, Math.min(size, Math.floor(end)));
    const out = new Uint8Array(to - from);
    if (from < HEADER_BYTES) {
      const { header } = await ready;
      out.set(header.subarray(from, Math.min(HEADER_BYTES, to)), 0);
    }
    if (to > HEADER_BYTES) {
      const stride = S + TAG;
      const first = Math.floor((Math.max(from, HEADER_BYTES) - HEADER_BYTES) / stride);
      const last = Math.floor((to - 1 - HEADER_BYTES) / stride);
      for (let i = first; i <= last; i++) {
        const sealed = await segment(i);
        const at = HEADER_BYTES + i * stride;
        const lo = Math.max(from, at);
        const hi = Math.min(to, at + sealed.length);
        out.set(sealed.subarray(lo - at, hi - at), lo - from);
      }
    }
    return out;
  }

  return {
    header: ready.then((r) => r.header),
    size,
    slice,
    fileKey: ready.then((r) => r.fileKey),
  };
}
