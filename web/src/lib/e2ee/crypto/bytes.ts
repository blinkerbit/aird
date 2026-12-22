// Byte helpers every e2ee module uses: base64url without padding (format §0),
// UTF-8, joining, comparing and big-endian integers. Strict on input: a value
// that isn't canonical b64u is refused, so two encodings never name one key.

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64U_INDEX = new Map([...B64U].map((char, index) => [char, index]));
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export class FormatError extends Error {
  readonly code = 'bad_format';
  constructor(message: string) {
    super(`e2ee: ${message}`);
    this.name = 'FormatError';
  }
}

/**
 * The same bytes backed by a plain ArrayBuffer (WebCrypto's BufferSource):
 * as is when they already are, copied otherwise.
 */
export function ab(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) return bytes as Uint8Array<ArrayBuffer>;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function b64u(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64U[n >> 18]! + B64U[(n >> 12) & 63]! + B64U[(n >> 6) & 63]! + B64U[n & 63]!;
  }
  const left = bytes.length - i;
  if (left === 1) {
    const n = bytes[i]! << 16;
    out += B64U[n >> 18]! + B64U[(n >> 12) & 63]!;
  } else if (left === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64U[n >> 18]! + B64U[(n >> 12) & 63]! + B64U[(n >> 6) & 63]!;
  }
  return out;
}

/** Bytes from canonical b64u (no padding, no stray bits); throws FormatError otherwise. */
export function fromB64u(text: unknown, expectLength?: number): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string') throw new FormatError('expected a b64u string');
  if (text.length % 4 === 1) throw new FormatError('bad b64u length');
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const char of text) {
    const index = B64U_INDEX.get(char);
    if (index === undefined) throw new FormatError('bad b64u character');
    value = (value << 6) | index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >> bits) & 0xff;
    }
  }
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) throw new FormatError('non-canonical b64u');
  if (expectLength !== undefined && out.length !== expectLength) throw new FormatError(`expected ${expectLength} bytes, got ${out.length}`);
  return out;
}

/** Bytes from standard or URL-safe base64, padded or not (the old chat format uses btoa). */
export function fromAnyB64(text: unknown): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string') throw new FormatError('expected a base64 string');
  let end = text.length;
  while (end > 0 && text[end - 1] === '=') end--;
  return fromB64u(text.slice(0, end).replaceAll('+', '-').replaceAll('/', '_'));
}

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text);
}

/** Text from UTF-8; throws on invalid bytes. */
export function fromUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Equal length and bytes, without stopping at the first difference. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Byte-wise order (shorter first on a common prefix). */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

export function u32be(n: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new FormatError('uint32 out of range');
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

export function readU32be(bytes: Uint8Array, at: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, false);
}

/** Overwrite secret bytes once they are no longer needed (best effort). */
export function wipe(...parts: readonly (Uint8Array | null | undefined)[]): void {
  for (const part of parts) part?.fill(0);
}
