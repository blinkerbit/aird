// A guest link to Encrypted storage (docs/e2ee-format.md §7.4, link format v1):
//
//   https://<host>/v/<shareId>#k=<key>&n=<note>
//   https://<host>/v/<shareId>#p=<salt>.<sealed key>.<iv>&n=<note>   (with a password)
//
// Everything after # stays in the browser: the server only knows which
// ciphertext objects the link may fetch. Values are b64u (no padding).
//   k  the link key K (32 bytes)
//   p  K sealed with Argon2id(password, salt): aead(pk, iv, K, L('vault-link-pw|' + shareId))
//   n  iv(12) || aead(K, iv, note, L('vault-link|' + shareId)), the note being
//      {v:1, owner, folder, name, files?:[{id, name, type, size, key, thumb?:{id, key}}]}
// Without `files` the link opens a whole folder and K is its folder key;
// with them, each file's own key is in the note.
import type { Argon2Params } from '@lib/e2ee/crypto/argon2';
import { aeadOpen } from '@lib/e2ee/crypto/aead';
import { fromB64u, fromUtf8 } from '@lib/e2ee/crypto/bytes';
import { L } from '@lib/e2ee/crypto/label';

export const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const SEALED_KEY_BYTES = KEY_BYTES + 16;
const ID = /^[A-Za-z0-9_-]{22}$/;
const B64U_CHAR = /^[A-Za-z0-9_-]$/;
const FOLDER = /^(root|[A-Za-z0-9_-]{22})$/;
/** At most this many files in one note (builder F's Files code makes no more). */
const MAX_FILES = 1000;

/** Why a link can't be opened (the password one is asked for, not a failure). */
export type LinkProblem = 'incomplete' | 'password';

export class LinkError extends Error {
  readonly problem: LinkProblem;
  constructor(problem: LinkProblem, message: string) {
    super(message);
    this.name = 'LinkError';
    this.problem = problem;
  }
}

export interface PasswordLock {
  readonly salt: Uint8Array;
  readonly sealed: Uint8Array;
  readonly iv: Uint8Array;
}

export interface LinkParts {
  /** K, when the link carries it (k=). */
  readonly key: Uint8Array | null;
  /** K under a password (p=), when it doesn't. */
  readonly lock: PasswordLock | null;
  readonly note: { readonly iv: Uint8Array; readonly ct: Uint8Array };
}

export interface NoteFile {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  /** Plaintext bytes. */
  readonly size: number;
  /** The file key (raw, 32 bytes). */
  readonly key: Uint8Array;
  readonly thumb: { readonly id: string; readonly key: Uint8Array } | null;
}

export interface Note {
  readonly owner: string;
  readonly folder: string;
  readonly name: string;
  /** Null for a whole-folder link. */
  readonly files: readonly NoteFile[] | null;
}

const incomplete = (why: string) => new LinkError('incomplete', `vault link: ${why}`);

/**
 * A value as an app may have left it: percent-encoded, wrapped, with base64
 * padding or the standard alphabet, or with a full stop or bracket after it.
 */
function clean(value: string): string {
  let text = value;
  try {
    text = decodeURIComponent(text);
  } catch {
    // Not percent-encoded after all.
  }
  text = text.replace(/\s/g, '').replaceAll('+', '-').replaceAll('/', '_');
  let end = text.length;
  while (end > 0 && !B64U_CHAR.test(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

function bytes(value: string, length?: number): Uint8Array<ArrayBuffer> {
  try {
    return fromB64u(value, length);
  } catch {
    throw incomplete('a value is not b64u of the right length');
  }
}

function params(hash: string): Map<string, string> {
  const out = new Map<string, string>();
  const text = hash.startsWith('#') ? hash.slice(1) : hash;
  // Split by hand: URLSearchParams would turn a '+' a mail app put back into a space.
  for (const part of text.split('&')) {
    const at = part.indexOf('=');
    if (at < 1) continue;
    const name = part.slice(0, at).trim().toLowerCase();
    if (!out.has(name)) out.set(name, part.slice(at + 1));
  }
  return out;
}

/** The link's parts from `location.hash`; LinkError('incomplete') when they aren't all there. */
export function parseFragment(hash: string): LinkParts {
  const found = params(hash);
  const n = found.get('n');
  if (n === undefined) throw incomplete('no note');
  const sealedNote = bytes(clean(n));
  if (sealedNote.length < IV_BYTES + 16 + 2) throw incomplete('note too short');
  const note = { iv: sealedNote.slice(0, IV_BYTES), ct: sealedNote.slice(IV_BYTES) };
  const k = found.get('k');
  if (k !== undefined) return { key: bytes(clean(k), KEY_BYTES), lock: null, note };
  const p = found.get('p');
  if (p === undefined) throw incomplete('no key');
  let raw = p;
  try {
    raw = decodeURIComponent(p);
  } catch {
    // As it is.
  }
  const pieces = raw.split('.').map(clean).filter(Boolean);
  if (pieces.length !== 3) throw incomplete('password part has the wrong shape');
  const [salt, sealed, iv] = pieces as [string, string, string];
  return { key: null, lock: { salt: bytes(salt, SALT_BYTES), sealed: bytes(sealed, SEALED_KEY_BYTES), iv: bytes(iv, IV_BYTES) }, note };
}

let testParams: Argon2Params | null = null;

/** Tests only: weak Argon2 parameters, so a password link opens in milliseconds. */
export function setArgon2ParamsForTests(next: Argon2Params | null): void {
  testParams = next;
}

/** K from a password link; LinkError('password') when the password doesn't open it. */
export async function unlockWithPassword(lock: PasswordLock, password: string, shareId: string): Promise<Uint8Array> {
  const argon = await import('@lib/e2ee/crypto/argon2');
  const pk = await argon.argon2idHere(argon.passphraseBytes(password), lock.salt, testParams ?? argon.ARGON2_PARAMS);
  try {
    const key = await aeadOpen(pk, lock.iv, lock.sealed, L(`vault-link-pw|${shareId}`));
    if (key.length !== KEY_BYTES) throw incomplete('the key under the password is not 32 bytes');
    return key;
  } catch (error) {
    if (error instanceof LinkError) throw error;
    throw new LinkError('password', 'vault link: wrong password');
  } finally {
    pk.fill(0);
  }
}

function text(value: unknown, max = 1000): string {
  if (typeof value !== 'string' || value.length > max) throw incomplete('note has a bad field');
  return value;
}

function noteFile(value: unknown): NoteFile {
  const item = (value ?? {}) as Record<string, unknown>;
  const id = text(item['id'], 22);
  if (!ID.test(id)) throw incomplete('note has a bad file id');
  const size = item['size'];
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw incomplete('note has a bad file size');
  const thumbValue = item['thumb'] as Record<string, unknown> | null | undefined;
  let thumb: NoteFile['thumb'] = null;
  if (thumbValue && typeof thumbValue === 'object') {
    const thumbId = text(thumbValue['id'], 22);
    if (!ID.test(thumbId)) throw incomplete('note has a bad thumbnail id');
    thumb = { id: thumbId, key: bytes(text(thumbValue['key'], 64), KEY_BYTES) };
  }
  return {
    id,
    name: text(item['name']) || id,
    type: typeof item['type'] === 'string' ? text(item['type'], 200) : '',
    size,
    key: bytes(text(item['key'], 64), KEY_BYTES),
    thumb,
  };
}

/** The note, opened with K; LinkError('incomplete') when K, the share id or the note don't match. */
export async function openNote(key: Uint8Array, shareId: string, sealed: LinkParts['note']): Promise<Note> {
  let raw: unknown;
  try {
    raw = JSON.parse(fromUtf8(await aeadOpen(key, sealed.iv, sealed.ct, L(`vault-link|${shareId}`))));
  } catch {
    throw incomplete('the note does not open with this key');
  }
  const note = (raw ?? {}) as Record<string, unknown>;
  if (note['v'] !== 1) throw incomplete('unknown note version');
  const owner = text(note['owner'], 128);
  const folder = text(note['folder'], 22);
  if (!owner || !FOLDER.test(folder)) throw incomplete('note names no folder');
  const files = note['files'];
  if (files !== undefined && files !== null && (!Array.isArray(files) || files.length > MAX_FILES)) throw incomplete('note has a bad file list');
  return {
    owner,
    folder,
    name: typeof note['name'] === 'string' ? text(note['name']) : '',
    files: Array.isArray(files) ? files.map(noteFile) : null,
  };
}
