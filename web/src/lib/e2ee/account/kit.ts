// The recovery kit (format §3): 32 secret bytes shown as 24 BIP-39 English
// words (256 bits plus an 8-bit SHA-256 checksum). Parsing takes any
// whitespace and case, and finds the words inside the kit's whole text.
//
// The locked kit for email (kitBlob, docs/build-notes/e2ee-built-B.md "Locked kit"):
//   key = Argon2id(NFKC(code without spaces or dashes, upper case), salt16, 64 MiB, t 3, p 1)
//   blob = "aird-kit:1:" + b64u(canon({v:1, salt, m, t, p, iv, ct}))
//   ct = aead(key, iv, utf8(kit text), aad = L('kit-blob'))
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { aeadOpen, aeadSeal, IV_BYTES } from '../crypto/aead';
import { ARGON2_PARAMS, ARGON2_SALT_BYTES, checkArgon2Params, passphraseBytes, type Argon2Params } from '../crypto/argon2';
import { ab, b64u, FormatError, fromB64u, fromUtf8, utf8 } from '../crypto/bytes';
import { canon } from '../crypto/canon';
import { L } from '../crypto/label';
import { randomBytes, type Rng } from '../crypto/random';
import { heavy } from '../worker-client';

export const KIT_WORDS = 24;
export const WORDLIST: readonly string[] = wordlist;
const WORD_SET = new Set(wordlist);

/** The 24 words for a 32-byte secret. */
export function secretToWords(secret: Uint8Array): string[] {
  if (secret.length !== 32) throw new FormatError('recovery secret must be 32 bytes');
  return entropyToMnemonic(secret, wordlist).split(' ');
}

/** The 24 words found in `text` (a kit's full text, or just the words), or null. */
export function findWords(text: string): string[] | null {
  const tokens = text.toLowerCase().match(/[a-z]+/g) ?? [];
  // The last run of 24 list words whose checksum holds: the kit's other words
  // ("site", "date") may be list words too.
  for (let end = tokens.length; end >= KIT_WORDS; end--) {
    const run = tokens.slice(end - KIT_WORDS, end);
    if (run.every((word) => WORD_SET.has(word)) && validateMnemonic(run.join(' '), wordlist)) return run;
  }
  return null;
}

/** The secret from words or kit text; throws a FormatError('bad_kit') when they don't add up. */
export function wordsToSecret(wordsOrText: string | readonly string[]): Uint8Array<ArrayBuffer> {
  const words = findWords(typeof wordsOrText === 'string' ? wordsOrText : wordsOrText.join(' '));
  if (!words) throw new FormatError('bad_kit');
  return ab(mnemonicToEntropy(words.join(' '), wordlist));
}

/** Whether `answer` is word `index` (0-based) of the kit, any case and spacing. */
export function confirmKitWord(words: string[], index: number, answer: string): boolean {
  const want = words[index];
  return typeof want === 'string' && answer.trim().toLowerCase() === want;
}

/** The kit's text: the site, the username, the date and the words (format §3). */
export function kitText(words: readonly string[], info: { readonly host: string; readonly user: string; readonly created: number }): string {
  const date = new Date(info.created).toISOString().slice(0, 10);
  return [
    'Aird recovery kit',
    `Site: ${info.host}`,
    `Username: ${info.user}`,
    `Date: ${date}`,
    '',
    words.join(' '),
    '',
  ].join('\n');
}

function codeBytes(code: string): Uint8Array {
  const clean = code.replace(/[\s-]+/g, '').toUpperCase();
  if (!clean) throw new FormatError('bad_code');
  return passphraseBytes(clean);
}

const BLOB_PREFIX = 'aird-kit:1:';

interface BlobBody {
  readonly v: 1;
  readonly salt: string;
  readonly m: number;
  readonly t: number;
  readonly p: number;
  readonly iv: string;
  readonly ct: string;
}

/** The kit text locked with `code`, for email. */
export async function lockKit(text: string, code: string, opts: { rng?: Rng; params?: Argon2Params } = {}): Promise<string> {
  const rng = opts.rng ?? randomBytes;
  const params = opts.params ?? ARGON2_PARAMS;
  const salt = rng(ARGON2_SALT_BYTES);
  const key = await (await heavy()).argon2id(codeBytes(code), salt, params);
  const iv = rng(IV_BYTES);
  const ct = await aeadSeal(key, iv, utf8(text), L('kit-blob'));
  const body: BlobBody = { v: 1, salt: b64u(salt), m: params.m, t: params.t, p: params.p, iv: b64u(iv), ct: b64u(ct) };
  return BLOB_PREFIX + b64u(utf8(canon(body)));
}

/** The kit text inside a locked kit (OpenError when the code is wrong). */
export async function unlockKit(blob: string, code: string, allowWeak = false): Promise<string> {
  const text = blob.trim();
  if (!text.startsWith(BLOB_PREFIX)) throw new FormatError('bad_kit');
  let body: BlobBody;
  try {
    body = JSON.parse(fromUtf8(fromB64u(text.slice(BLOB_PREFIX.length)))) as BlobBody;
  } catch {
    throw new FormatError('bad_kit');
  }
  if (body?.v !== 1) throw new FormatError('bad_kit');
  const params = checkArgon2Params(body, allowWeak);
  const key = await (await heavy()).argon2id(codeBytes(code), fromB64u(body.salt, ARGON2_SALT_BYTES), params);
  return fromUtf8(await aeadOpen(key, fromB64u(body.iv, IV_BYTES), fromB64u(body.ct), L('kit-blob')));
}
