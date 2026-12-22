// Sealed values (format §6.1, §8):
//   field: e2e1.<e>.<b64u iv>.<b64u ct>, ct = aead(sub(K_e,'field'), iv, utf8(text),
//          aad = L('field|' + space + '|' + e + '|' + field))
//   push:  {v:1, space, e, iv, ct = aead(sub(K_e,'push'), iv, canon({title, body, url?}),
//          aad = L('push|' + space + '|' + e))}, kept under 3 KB by cutting the text first.
import { aeadOpen, aeadSeal, IV_BYTES } from '../crypto/aead';
import { b64u, FormatError, fromB64u, fromUtf8, utf8 } from '../crypto/bytes';
import { canon } from '../crypto/canon';
import { L } from '../crypto/label';
import { randomBytes, type Rng } from '../crypto/random';
import type { SealedPush } from '../types';

export const SEALED_PATTERN = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;

export function isSealed(value: unknown): value is string {
  return typeof value === 'string' && SEALED_PATTERN.test(value);
}

/** The epoch a sealed value was made with. */
export function sealedEpoch(value: string): number {
  if (!isSealed(value)) throw new FormatError('not a sealed value');
  return Number(value.split('.')[1]);
}

const fieldAad = (space: string, epoch: number, field: string) => L(`field|${space}|${epoch}|${field}`);

export async function sealField(key: CryptoKey, space: string, epoch: number, field: string, text: string, rng: Rng = randomBytes): Promise<string> {
  const iv = rng(IV_BYTES);
  const ct = await aeadSeal(key, iv, utf8(text), fieldAad(space, epoch, field));
  return `e2e1.${epoch}.${b64u(iv)}.${b64u(ct)}`;
}

export async function openField(key: CryptoKey, space: string, field: string, sealed: string): Promise<string> {
  const [, e, iv, ct] = sealed.split('.');
  return fromUtf8(await aeadOpen(key, fromB64u(iv, IV_BYTES), fromB64u(ct), fieldAad(space, Number(e), field)));
}

/** Push payloads stay under 3 KB (format §8). */
export const PUSH_MAX_BYTES = 3072;
/** Room left for the plaintext once the JSON, base64 and tag are paid for. */
const PUSH_PLAIN_MAX = 2000;

/** Cut a string to at most `max` UTF-8 bytes, at a character boundary. */
export function cutUtf8(text: string, max: number): string {
  if (utf8(text).length <= max) return text;
  let out = '';
  let used = 0;
  for (const char of text) {
    const size = utf8(char).length;
    if (used + size > max - 3) break;
    out += char;
    used += size;
  }
  return `${out}…`;
}

export interface PushText {
  readonly title: string;
  readonly body: string;
  readonly url?: string;
}

/** The notification text, cut so the sealed payload stays under 3 KB. */
export function fitPush(n: PushText, space: string): PushText {
  const budget = PUSH_PLAIN_MAX - Math.min(400, utf8(space).length);
  const url = n.url && utf8(n.url).length <= 400 ? n.url : undefined;
  const title = cutUtf8(n.title, 200);
  const room = budget - utf8(canon({ title, body: '', url })).length;
  return { title, body: cutUtf8(n.body, Math.max(0, room)), ...(url ? { url } : {}) };
}

export async function sealPushText(key: CryptoKey, space: string, epoch: number, n: PushText, rng: Rng = randomBytes): Promise<SealedPush> {
  const iv = rng(IV_BYTES);
  const fitted = fitPush(n, space);
  const ct = await aeadSeal(key, iv, utf8(canon(fitted)), L(`push|${space}|${epoch}`));
  return { v: 1, space, e: epoch, iv: b64u(iv), ct: b64u(ct) };
}

/** The push text (for tests and the page; the service worker has its own copy of this). */
export async function openPushText(key: CryptoKey, push: SealedPush): Promise<PushText> {
  const plain = await aeadOpen(key, fromB64u(push.iv, IV_BYTES), fromB64u(push.ct), L(`push|${push.space}|${push.e}`));
  return JSON.parse(fromUtf8(plain)) as PushText;
}
