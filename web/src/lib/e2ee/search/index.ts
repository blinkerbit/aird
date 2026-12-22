// The on-device encrypted search index (docs/e2ee-api.md §2.5), in the
// 'search' store of IndexedDB 'aird-e2ee'. Two non-extractable keys made on
// first use and kept in the device store: an HMAC key that names tokens,
// documents and spaces (HMAC-SHA-256(searchKey, token)[0..12]), and an AES-GCM
// key that seals each document. Results are ranked by matched tokens, then
// recency.
import { aeadOpen, aeadSeal, IV_BYTES } from '../crypto/aead';
import { b64u, fromB64u, fromUtf8, utf8 } from '../crypto/bytes';
import { canon } from '../crypto/canon';
import { L } from '../crypto/label';
import { randomBytes } from '../crypto/random';
import { db, getSearchKeys, putSearchKeys, type SearchEntry, type SearchKeys } from '../store';
import type { SearchDoc, SearchHit } from '../types';
import { docTokens, queryTokens } from './tokens';

const TOKEN_BYTES = 12;
const NAME_BYTES = 16;
const DEFAULT_LIMIT = 20;
/** Documents opened per query at most (the best-scoring ones). */
const MAX_OPEN = 400;
const DOC_AAD = L('search-doc');

let keys: Promise<SearchKeys> | null = null;

function searchKeys(): Promise<SearchKeys> {
  keys ??= (async () => {
    const kept = await getSearchKeys();
    if (kept) return kept;
    const made: SearchKeys = {
      enc: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
      mac: await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
    };
    await putSearchKeys(made);
    return made;
  })().catch((error: unknown) => {
    keys = null;
    throw error;
  });
  return keys;
}

async function name(mac: CryptoKey, text: string, bytes: number): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', mac, utf8(text)));
  return b64u(sig.subarray(0, bytes));
}

const tokenName = (mac: CryptoKey, token: string) => name(mac, `tok|${token}`, TOKEN_BYTES);
const docName = (mac: CryptoKey, id: string) => name(mac, `doc|${id}`, NAME_BYTES);
const spaceName = (mac: CryptoKey, space: string) => name(mac, `space|${space}`, NAME_BYTES);

async function put(doc: SearchDoc): Promise<void> {
  const { enc, mac } = await searchKeys();
  const tokens = docTokens(`${doc.title ?? ''} ${doc.text}`);
  const iv = randomBytes(IV_BYTES);
  const plain: SearchDoc = { id: doc.id, space: doc.space, kind: doc.kind, text: doc.text, at: Math.floor(doc.at), url: doc.url, ...(doc.title ? { title: doc.title } : {}) };
  const entry: SearchEntry = {
    k: await docName(mac, doc.id),
    sp: await spaceName(mac, doc.space),
    toks: await Promise.all(tokens.map((token) => tokenName(mac, token))),
    iv: b64u(iv),
    ct: b64u(await aeadSeal(enc, iv, utf8(canon(plain)), DOC_AAD)),
  };
  await (await db()).put('search', entry);
}

async function remove(id: string): Promise<void> {
  const { mac } = await searchKeys();
  await (await db()).delete('search', await docName(mac, id));
}

async function removeSpace(space: string): Promise<void> {
  const { mac } = await searchKeys();
  const named = await spaceName(mac, space);
  const database = await db();
  const tx = database.transaction('search', 'readwrite');
  for (const key of await tx.store.index('sp').getAllKeys(named)) await tx.store.delete(key);
  await tx.done;
}

async function query(q: string, opts: { kinds?: string[]; limit?: number } = {}): Promise<SearchHit[]> {
  const tokens = queryTokens(q);
  if (!tokens.length) return [];
  const { enc, mac } = await searchKeys();
  const names = await Promise.all(tokens.map((t) => tokenName(mac, t)));
  const database = await db();
  // Named first: a transaction ends when it waits on anything but its own requests.
  const index = database.transaction('search').store.index('toks');
  const scores = new Map<string, number>();
  for (const token of names) {
    for (const key of await index.getAllKeys(token)) scores.set(key, (scores.get(key) ?? 0) + 1);
  }
  const best = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_OPEN);
  const kinds = opts.kinds?.length ? new Set(opts.kinds) : null;
  const hits: SearchHit[] = [];
  for (const [key, score] of best) {
    const entry = await database.get('search', key);
    if (!entry) continue;
    try {
      const doc = JSON.parse(fromUtf8(await aeadOpen(enc, fromB64u(entry.iv, IV_BYTES), fromB64u(entry.ct), DOC_AAD))) as SearchDoc;
      if (!kinds || kinds.has(doc.kind)) hits.push({ ...doc, score });
    } catch {
      // Sealed under a key this browser no longer has: skip it.
    }
  }
  hits.sort((a, b) => b.score - a.score || b.at - a.at);
  return hits.slice(0, opts.limit ?? DEFAULT_LIMIT);
}

async function clear(): Promise<void> {
  await (await db()).clear('search');
}

/** Sign-out: the keys go with the database. */
export function forgetSearchKeys(): void {
  keys = null;
}

export const search = { put, remove, removeSpace, query, clear };
