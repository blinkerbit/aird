// Reading encrypted file objects (format §7.1, §7.2): any plaintext range by
// fetching only the segments that cover it, or the whole file. Every segment
// is checked, with the last-segment flag set by its position, so a cut,
// reordered or extended file fails instead of giving partial plaintext.
// The decrypt* calls take the container key (the header's wrapped file key is
// opened first); the decipher* calls take the file key itself (chat
// attachments carry it in the sealed message).
import { concat } from '../crypto/bytes';
import { E2EEError } from '../errors';
import { cipherSizeOf, HEADER_BYTES, openFileKey, openSegment, parseHeader, segmentCount, TAG, type FileHeader } from './format';

/** Inclusive byte range, like HTTP Range. */
export type FetchCipher = (a: number, b: number) => Promise<Uint8Array>;

const headers = new WeakMap<FetchCipher, WeakMap<CryptoKey, Promise<{ header: FileHeader; fileKey: CryptoKey }>>>();

function opened(fetchCipher: FetchCipher, containerKey: CryptoKey): Promise<{ header: FileHeader; fileKey: CryptoKey }> {
  let byKey = headers.get(fetchCipher);
  if (!byKey) {
    byKey = new WeakMap();
    headers.set(fetchCipher, byKey);
  }
  let hit = byKey.get(containerKey);
  if (!hit) {
    hit = (async () => {
      const header = parseHeader(await fetchCipher(0, HEADER_BYTES - 1));
      return { header, fileKey: await openFileKey(header, containerKey) };
    })();
    hit.catch(() => byKey.delete(containerKey));
    byKey.set(containerKey, hit);
  }
  return hit;
}

/** Plaintext bytes [a, b] (inclusive; b is clamped to the end) of a ciphertext of `size` bytes. */
export async function decryptRange(fetchCipher: FetchCipher, size: number, containerKey: CryptoKey, a: number, b: number): Promise<Uint8Array> {
  const { header, fileKey } = await opened(fetchCipher, containerKey);
  return readRange(fetchCipher, size, header, fileKey, a, b);
}

async function readRange(fetchCipher: FetchCipher, size: number, header: FileHeader, fileKey: CryptoKey, a: number, b: number): Promise<Uint8Array> {
  const S = header.segmentSize;
  const count = segmentCount(size, S);
  const plain = size - HEADER_BYTES - TAG * count;
  const last = Math.min(b, plain - 1);
  if (!Number.isSafeInteger(a) || a < 0 || a > last) return new Uint8Array(0);
  const stride = S + TAG;
  const first = Math.floor(a / S);
  const end = Math.floor(last / S);
  const from = HEADER_BYTES + first * stride;
  const to = Math.min(size - 1, HEADER_BYTES + end * stride + stride - 1);
  const bytes = await fetchCipher(from, to);
  if (bytes.length !== to - from + 1) throw new E2EEError('bad_file', 'e2ee: the server sent a different range');
  const parts: Uint8Array[] = [];
  for (let i = first; i <= end; i++) {
    const at = (i - first) * stride;
    parts.push(await openSegment(fileKey, header, i, count, bytes.subarray(at, Math.min(bytes.length, at + stride))));
  }
  const joined = concat(...parts);
  return joined.slice(a - first * S, last - first * S + 1);
}

/** The whole plaintext of an encrypted object. */
export async function decryptBlob(cipher: Blob, containerKey: CryptoKey, type = ''): Promise<Blob> {
  const header = parseHeader(new Uint8Array(await cipher.slice(0, HEADER_BYTES).arrayBuffer()));
  return openWhole(cipher, header, await openFileKey(header, containerKey), type);
}

async function openWhole(cipher: Blob, header: FileHeader, fileKey: CryptoKey, type: string): Promise<Blob> {
  const count = segmentCount(cipher.size, header.segmentSize);
  const stride = header.segmentSize + TAG;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < count; i++) {
    const at = HEADER_BYTES + i * stride;
    const sealed = new Uint8Array(await cipher.slice(at, Math.min(cipher.size, at + stride)).arrayBuffer());
    parts.push((await openSegment(fileKey, header, i, count, sealed)) as Uint8Array<ArrayBuffer>);
  }
  return new Blob(parts, { type });
}

/** The file key of an object, from its header (extractable: to share one file, format §7.4). */
export async function fileKeyOf(cipherHeader: Uint8Array, containerKey: CryptoKey): Promise<CryptoKey> {
  return openFileKey(parseHeader(cipherHeader), containerKey, true);
}

/** Reads plaintext bytes [start, end] (inclusive), fetching ciphertext ranges with `fetchCipher`. */
export type DecipherRead = (start: number, end: number, fetchCipher: FetchCipher) => Promise<Uint8Array>;

/**
 * A reader for an object of `plainSize` bytes under its file key: the header
 * is fetched once, then each call fetches only the segments it needs. The
 * shape the transfer engine's decrypted download asks for.
 */
export function decipher(fileKey: CryptoKey, plainSize: number): DecipherRead {
  let header: Promise<FileHeader> | null = null;
  return async (start, end, fetchCipher) => {
    // Fetched once; asked again after a failure.
    header ??= fetchCipher(0, HEADER_BYTES - 1)
      .then(parseHeader)
      .catch((error: unknown) => {
        header = null;
        throw error;
      });
    const parsed = await header;
    return readRange(fetchCipher, cipherSizeOf(plainSize, parsed.segmentSize), parsed, fileKey, start, end);
  };
}

/** The whole plaintext of an object under its file key (every segment checked). */
export async function decipherBlob(cipher: Blob | Uint8Array, fileKey: CryptoKey, type = ''): Promise<Blob> {
  const blob = cipher instanceof Blob ? cipher : new Blob([cipher as Uint8Array<ArrayBuffer>]);
  const header = parseHeader(new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer()));
  return openWhole(blob, header, fileKey, type);
}
