// The encrypted file object (format §7.1):
//   0   8   magic "AIRDE2E\x01"
//   8   4   segment size S, uint32 big-endian (65536)
//   12  16  file id (random)
//   28  7   nonce prefix (random)
//   35  12  key iv
//   47  48  wrapped file key: aead(containerKey, keyIv, fileKey32, aad = L('filekey|' + b64u(fileId)))
//   95  1   0x00 (reserved)
//   96  …   segments: aead(fileKey, prefix || uint32be(i) || flag, seg, aad = header[0..96]),
//           flag 1 on the last segment only; each is len(seg) + 16 bytes.
import { aeadOpen, importAesKey } from '../crypto/aead';
import { b64u, concat, equalBytes, readU32be, u32be, utf8 } from '../crypto/bytes';
import { L } from '../crypto/label';
import { E2EEError } from '../errors';

export const SEG = 65536;
export const HEADER_BYTES = 96;
export const TAG = 16;
export const MAGIC = concat(utf8('AIRDE2E'), new Uint8Array([1]));
const MIN_SEG = 1024;
const MAX_SEG = 1 << 24;

export interface FileHeader {
  readonly bytes: Uint8Array;
  readonly segmentSize: number;
  readonly fileId: Uint8Array;
  readonly prefix: Uint8Array;
  readonly keyIv: Uint8Array;
  readonly wrappedKey: Uint8Array;
}

export const fileKeyAad = (fileId: Uint8Array) => L(`filekey|${b64u(fileId)}`);

export function buildHeader(parts: { segmentSize: number; fileId: Uint8Array; prefix: Uint8Array; keyIv: Uint8Array; wrappedKey: Uint8Array }): Uint8Array<ArrayBuffer> {
  const header = concat(MAGIC, u32be(parts.segmentSize), parts.fileId, parts.prefix, parts.keyIv, parts.wrappedKey, new Uint8Array([0]));
  if (header.length !== HEADER_BYTES) throw new E2EEError('bad_file', 'e2ee: header parts have the wrong sizes');
  return header;
}

export function parseHeader(bytes: Uint8Array): FileHeader {
  if (bytes.length < HEADER_BYTES) throw new E2EEError('bad_file', 'e2ee: file too short for a header');
  const header = bytes.slice(0, HEADER_BYTES);
  if (!equalBytes(header.subarray(0, 8), MAGIC)) throw new E2EEError('bad_file', 'e2ee: not an encrypted Aird file');
  if (header[95] !== 0) throw new E2EEError('bad_file', 'e2ee: reserved header byte set');
  const segmentSize = readU32be(header, 8);
  if (segmentSize < MIN_SEG || segmentSize > MAX_SEG) throw new E2EEError('bad_file', 'e2ee: bad segment size');
  return {
    bytes: header,
    segmentSize,
    fileId: header.slice(12, 28),
    prefix: header.slice(28, 35),
    keyIv: header.slice(35, 47),
    wrappedKey: header.slice(47, 95),
  };
}

/** Segments in a ciphertext of `cipherSize` bytes; throws when no file of that size can exist. */
export function segmentCount(cipherSize: number, segmentSize = SEG): number {
  const body = cipherSize - HEADER_BYTES;
  if (!Number.isSafeInteger(cipherSize) || body < TAG) throw new E2EEError('bad_file', 'e2ee: ciphertext too short');
  const n = Math.ceil(body / (segmentSize + TAG));
  const last = body - (n - 1) * (segmentSize + TAG);
  if (last < TAG) throw new E2EEError('bad_file', 'e2ee: ciphertext has a torn segment');
  return n;
}

/** P = C − 96 − 16n. */
export function plainSizeOf(cipherSize: number, segmentSize = SEG): number {
  return cipherSize - HEADER_BYTES - TAG * segmentCount(cipherSize, segmentSize);
}

/** C for a plaintext of P bytes (an empty file has one empty segment). */
export function cipherSizeOf(plainSize: number, segmentSize = SEG): number {
  return HEADER_BYTES + plainSize + TAG * Math.max(1, Math.ceil(plainSize / segmentSize));
}

export function segmentNonce(prefix: Uint8Array, index: number, last: boolean): Uint8Array<ArrayBuffer> {
  return concat(prefix, u32be(index), new Uint8Array([last ? 1 : 0]));
}

/** The file key inside a header, as an extractable AES-GCM key (to share one file, format §7.4). */
export async function openFileKey(header: FileHeader, containerKey: CryptoKey, extractable = false): Promise<CryptoKey> {
  let raw: Uint8Array;
  try {
    raw = await aeadOpen(containerKey, header.keyIv, header.wrappedKey, fileKeyAad(header.fileId));
  } catch {
    throw new E2EEError('no_key', 'e2ee: the file key does not open with this container key');
  }
  try {
    return await importAesKey(raw, ['encrypt', 'decrypt'], extractable);
  } finally {
    raw.fill(0);
  }
}

/** Decrypt segment `index` of `count`; the last-segment flag is what the position says, so cuts and swaps fail. */
export async function openSegment(fileKey: CryptoKey, header: FileHeader, index: number, count: number, sealed: Uint8Array): Promise<Uint8Array> {
  try {
    return await aeadOpen(fileKey, segmentNonce(header.prefix, index, index === count - 1), sealed, header.bytes);
  } catch {
    throw new E2EEError('bad_file', `e2ee: segment ${index} does not open (cut, reordered or changed)`);
  }
}
