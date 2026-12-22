// Safety numbers (format §4):
//   id(X)  = SHA-256(L('safety') || utf8(X.user) || X.gen1.ed || SHA-256(X.gen1.pq))
//   number = SHA-256(min(id(A), id(B)) || max(id(A), id(B)))
// Its first 30 bytes become 60 digits: six 5-byte chunks, each a big-endian
// integer mod 10^10, written as two groups of 5 (12 groups in all).
// See docs/build-notes/e2ee-built-B.md "Format questions" for why mod 10^10.
// QR: aird-safety:1:<b64u(min || max)>.
import { b64u, compareBytes, concat, fromB64u, utf8 } from '../crypto/bytes';
import { sha256 } from '../crypto/hash';
import { L } from '../crypto/label';
import type { Bundle } from '../types';

export function safetyId(user: string, identity: Pick<Bundle, 'ed' | 'pq'>): Uint8Array<ArrayBuffer> {
  return sha256(concat(L('safety'), utf8(user), fromB64u(identity.ed), sha256(fromB64u(identity.pq))));
}

export function safetyNumberOf(a: Uint8Array, b: Uint8Array): { digits: string; qr: string } {
  const [low, high] = compareBytes(a, b) <= 0 ? [a, b] : [b, a];
  const number = sha256(concat(low, high));
  const groups: string[] = [];
  for (let chunk = 0; chunk < 6; chunk++) {
    let value = 0n;
    for (const byte of number.subarray(chunk * 5, chunk * 5 + 5)) value = (value << 8n) | BigInt(byte);
    const ten = (value % 10_000_000_000n).toString().padStart(10, '0');
    groups.push(ten.slice(0, 5), ten.slice(5));
  }
  return { digits: groups.join(' '), qr: `aird-safety:1:${b64u(concat(low, high))}` };
}
