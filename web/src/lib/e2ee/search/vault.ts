// Encrypted storage's part of the on-device search index (./index.ts), for
// apps/files/vault/feed.ts and catchup.ts:
//   - one document read back by id (a file renamed on another device keeps
//     its words, and a file whose words are here isn't read again);
//   - the documents of one space (a file deleted on another device leaves);
//   - the background walk's progress, sealed in the same store under its own
//     name and label, with no tokens (so no query ever finds or opens it),
//     and so it goes whenever the index goes (sign-out, a removed device).
// The names and the document label are index.ts's; vault.test.ts checks
// that what index.ts puts is read back here.
import { aeadOpen, aeadSeal, IV_BYTES } from '../crypto/aead';
import { b64u, fromB64u, fromUtf8, utf8 } from '../crypto/bytes';
import { L } from '../crypto/label';
import { randomBytes } from '../crypto/random';
import { db, getSearchKeys, type SearchEntry } from '../store';
import type { SearchDoc } from '../types';

const NAME_BYTES = 16;
const DOC_AAD = L('search-doc');
const WALK_AAD = L('search-vault-walk');
const WALK_NAME = 'meta|vault-walk';

async function name(mac: CryptoKey, text: string): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', mac, utf8(text)));
  return b64u(sig.subarray(0, NAME_BYTES));
}

async function openDoc(enc: CryptoKey, entry: SearchEntry): Promise<SearchDoc | null> {
  try {
    return JSON.parse(fromUtf8(await aeadOpen(enc, fromB64u(entry.iv, IV_BYTES), fromB64u(entry.ct), DOC_AAD))) as SearchDoc;
  } catch {
    // Sealed under a key this browser no longer has.
    return null;
  }
}

/** The document put under `id`, or null (none, or the index was never used here). */
export async function vaultDoc(id: string): Promise<SearchDoc | null> {
  const keys = await getSearchKeys();
  if (!keys) return null;
  const entry = await (await db()).get('search', await name(keys.mac, `doc|${id}`));
  return entry ? openDoc(keys.enc, entry) : null;
}

/** Every document put in `space`. */
export async function vaultDocsIn(space: string): Promise<SearchDoc[]> {
  const keys = await getSearchKeys();
  if (!keys) return [];
  const entries = await (await db()).getAllFromIndex('search', 'sp', await name(keys.mac, `space|${space}`));
  const docs = await Promise.all(entries.map((entry) => openDoc(keys.enc, entry)));
  return docs.filter((doc): doc is SearchDoc => doc !== null);
}

/** The walk's progress as last written, or null. */
export async function readVaultWalk(): Promise<unknown> {
  const keys = await getSearchKeys();
  if (!keys) return null;
  const entry = await (await db()).get('search', await name(keys.mac, WALK_NAME));
  if (!entry) return null;
  try {
    return JSON.parse(fromUtf8(await aeadOpen(keys.enc, fromB64u(entry.iv, IV_BYTES), fromB64u(entry.ct), WALK_AAD))) as unknown;
  } catch {
    return null;
  }
}

/**
 * Keep the walk's progress; false when the index has no keys yet (nothing was
 * ever put here, so there is nothing to remember either).
 */
export async function writeVaultWalk(value: unknown): Promise<boolean> {
  const keys = await getSearchKeys();
  if (!keys) return false;
  const k = await name(keys.mac, WALK_NAME);
  const iv = randomBytes(IV_BYTES);
  const entry: SearchEntry = { k, sp: k, toks: [], iv: b64u(iv), ct: b64u(await aeadSeal(keys.enc, iv, utf8(JSON.stringify(value)), WALK_AAD)) };
  await (await db()).put('search', entry);
  return true;
}
