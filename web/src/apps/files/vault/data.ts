// Encrypted storage's folders on this device: reading and writing the sealed
// folder lists through the vault API (docs/e2ee-api.md §1.3), and their keys.
//
// Keys: the root folder's key is the sealed field `vault:root:key` of the
// person's own space (self:<user>), kept beside the root list. A subfolder's
// key is in its parent's entry. The people a folder is shared with open it
// with `fk` on the folder's box: the folder key sealed in the space
// vault:<owner>/<folder> (docs/build-notes/e2ee-built-F.md, "Shared folders").
//
// Writes: only the owner writes a folder list. A write sends the rev it was
// made from; when someone (another tab, another device) wrote first, the
// list is read again, the same change is made to it, and it is sent again.
import { signal, type Signal } from '@preact/signals';
import { getEngine } from '@engine';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { b64u, fromB64u } from '@lib/e2ee/crypto/bytes';
import { encodePath } from '@lib/files';
import { useMe } from '@shell';
import {
  emptyManifest,
  newFolderKey,
  newId,
  objectRel,
  openManifest,
  ROOT,
  sealManifest,
  type Box,
  type Change,
  type FolderEntry,
  type Manifest,
} from './model';

/** How long to wait for this page's keys to start before Encrypted storage shows as locked. */
const SETTLE_MS = 8_000;
const MAX_TRIES = 6;

export const me = (): string => useMe()?.user.username ?? '';
export const vaultFlag = (): boolean => useMe()?.flags['e2ee'] === true;
export const spaceOf = (owner: string, folder: string) => `vault:${owner}/${folder}`;
const selfSpace = () => `self:${me()}`;

let settling: Promise<void> | null = null;

/** lib/e2ee once this page's keys have started (or 8 s passed). */
export async function e2eeLib(): Promise<E2EELib> {
  const lib = await loadE2EE();
  if (lib.e2ee.state.value === 'disabled') {
    settling ??= new Promise<void>((done) => {
      const timer = setTimeout(done, SETTLE_MS);
      const stop = lib.e2ee.state.subscribe((state) => {
        if (state === 'disabled') return;
        clearTimeout(timer);
        queueMicrotask(() => stop());
        done();
      });
    });
    await settling;
  }
  return lib;
}

// --------------------------------------------------------------------------- the API

interface Answer {
  readonly rev: number;
  readonly manifest: Box;
  readonly parent: string | null;
  readonly key?: string;
}

const seg = encodeURIComponent;
const folderUrl = (owner: string, folder: string) => `/api/keys/vault/${seg(owner)}/${seg(folder)}`;

/** The server's error code ('stale_rev', 'not_found', …), this module's own ('no_key', 'locked'), or ''. */
export function codeOf(error: unknown): string {
  const e = error as { reason?: unknown; message?: unknown; code?: unknown } | null;
  for (const value of [e?.reason, e?.message, e?.code]) {
    if (typeof value === 'string' && /^[a-z][a-z0-9_]{1,40}$/.test(value)) return value;
  }
  return '';
}

export function isCode(error: unknown, ...codes: string[]): boolean {
  return codes.includes(codeOf(error));
}

async function call<T>(method: string, path: string, json?: unknown): Promise<T> {
  const lib = await e2eeLib();
  return lib.keysRequest<T>(method, path, json);
}

const getFolder = (owner: string, folder: string) => call<Answer>('GET', folderUrl(owner, folder));
const putFolder = (owner: string, folder: string, body: Record<string, unknown>) => call<{ rev: number }>('PUT', folderUrl(owner, folder), body);
const dropFolder = (owner: string, folder: string) => call<unknown>('DELETE', folderUrl(owner, folder));

export interface Members {
  readonly owner: string;
  readonly members: readonly string[];
  readonly space: string;
}

export const listMembers = (owner: string, folder: string) => call<Members>('GET', `${folderUrl(owner, folder)}/members`);
export const addMember = (owner: string, folder: string, user: string) => call<Members>('POST', `${folderUrl(owner, folder)}/members`, { user });
export const removeMember = (owner: string, folder: string, user: string) => call<unknown>('DELETE', `${folderUrl(owner, folder)}/members/${seg(user)}`);

export interface LinkRecord {
  readonly id: string;
  readonly folderId: string;
  readonly objects: '*' | readonly string[];
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  readonly opens: number;
}

export const createLink = (body: { folderId: string; objects: '*' | readonly string[]; expiresAt?: number }) =>
  call<{ id: string; share: LinkRecord }>('POST', '/api/keys/vault-shares', body);
/** The owner's links to a folder, newest first (the server answers `{shares}`). */
export const listLinks = (folder: string) =>
  call<{ shares: LinkRecord[] }>('GET', `/api/keys/vault-shares?folderId=${seg(folder)}`).then((answer) => answer.shares);
export const revokeLink = (id: string) => call<LinkRecord>('DELETE', `/api/keys/vault-shares/${seg(id)}`);

/** Where an object's ciphertext is read (answers Range). */
export function objectUrl(owner: string, folder: string, object: string): string {
  if (!owner || owner === me()) return `/files/${encodePath(objectRel(folder, object))}?download=1`;
  return `${folderUrl(owner, folder)}/o/${seg(object)}`;
}

/** Delete objects of the person's own (best effort: an object left over is only bytes). */
export async function deleteObjects(folder: string, objects: readonly string[]): Promise<void> {
  const http = getEngine().http;
  await Promise.all(
    objects.map((object) =>
      http.request('/delete', { method: 'POST', body: new URLSearchParams({ path: objectRel(folder, object) }), expect: 'none' }).catch(() => undefined),
    ),
  );
}

/** Upload a small object at once (thumbnails, edits under 32 MiB go through the engine instead). */
export async function putSmallObject(folder: string, object: string, bytes: Uint8Array): Promise<void> {
  await getEngine().http.request('/upload', {
    method: 'POST',
    body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
    headers: {
      'X-Upload-Dir': encodeURIComponent(`.aird-vault/${folder}`),
      'X-Upload-Filename': encodeURIComponent(`${object}.e2e`),
      'Content-Type': 'application/octet-stream',
    },
    expect: 'none',
    timeoutMs: 0,
  });
}

// --------------------------------------------------------------------------- folders

export interface FolderView {
  readonly owner: string;
  readonly folder: string;
  readonly rev: number;
  readonly manifest: Manifest;
  /** The folder key (raw). */
  readonly key: Uint8Array;
  /** The box's fk (shared with people), kept on every write. */
  readonly fk?: string;
  readonly parent: string | null;
}

export type FolderStatus =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly view: FolderView }
  | { readonly status: 'missing' }
  | { readonly status: 'locked'; readonly reason: 'locked' | 'off' | 'pending' | 'no_key' }
  | { readonly status: 'error'; readonly code: string };

const keys = new Map<string, Uint8Array>();
const views = new Map<string, Signal<FolderStatus>>();
const kid = (owner: string, folder: string) => `${owner}/${folder}`;

/** A folder's state, as a signal the screens read. */
export function folderSignal(owner: string, folder: string): Signal<FolderStatus> {
  const id = kid(owner, folder);
  let found = views.get(id);
  if (!found) {
    found = signal<FolderStatus>({ status: 'loading' });
    views.set(id, found);
  }
  return found;
}

/** The latest view of a folder this tab read, if any. */
export function knownView(owner: string, folder: string): FolderView | null {
  const state = views.get(kid(owner, folder))?.peek();
  return state?.status === 'ready' ? state.view : null;
}

async function openRootKey(lib: E2EELib, sealed: string | undefined): Promise<Uint8Array> {
  if (!sealed) throw new Error('no_key');
  return fromB64u(await lib.space(selfSpace()).open('vault:root:key', sealed), 32);
}

/** The key (and the one before it, during a re-key) a folder's entry in its parent holds. */
async function keysInParent(owner: string, folder: string, parentId: string, depth: number): Promise<Uint8Array[]> {
  try {
    const parent = await readFolder(owner, parentId, { depth: depth + 1 });
    const entry = parent.manifest.entries[folder];
    if (entry?.kind !== 'folder') return [];
    return entry.prev ? [fromB64u(entry.key, 32), fromB64u(entry.prev, 32)] : [fromB64u(entry.key, 32)];
  } catch {
    // A folder shared on its own: its parent isn't readable here.
    return [];
  }
}

/** The keys that may open a folder's list, most likely first (a re-key in progress leaves two). */
async function keysFor(lib: E2EELib, owner: string, folder: string, answer: Answer, depth = 0): Promise<Uint8Array[]> {
  const cached = keys.get(kid(owner, folder));
  if (cached) return [cached];
  const out: Uint8Array[] = [];
  if (folder === ROOT && owner === me()) out.push(await openRootKey(lib, answer.key));
  if (answer.parent && depth < 64) out.push(...(await keysInParent(owner, folder, answer.parent, depth)));
  if (answer.manifest.fk) {
    try {
      out.push(fromB64u(await lib.space(spaceOf(owner, folder)).open('vault:key', answer.manifest.fk), 32));
    } catch {
      // Not (or no longer) in the folder's space.
    }
  }
  if (!out.length) throw new Error('no_key');
  return out;
}

/** The folder's list, opened with the first key that opens it. */
async function openWithKeys(lib: E2EELib, owner: string, folder: string, answer: Answer, depth: number): Promise<{ key: Uint8Array; manifest: Manifest }> {
  for (let round = 0; round < 2; round++) {
    for (const key of await keysFor(lib, owner, folder, answer, depth)) {
      try {
        const manifest = await openManifest(key, owner, folder, answer.manifest);
        keys.set(kid(owner, folder), key);
        return { key, manifest };
      } catch {
        // Try the next one.
      }
    }
    // Re-keyed since this tab learned the key: learn it again once.
    keys.delete(kid(owner, folder));
  }
  throw new Error('no_key');
}

function viewOf(owner: string, folder: string, answer: Answer, key: Uint8Array, manifest: Manifest): FolderView {
  return {
    owner,
    folder,
    rev: answer.rev,
    manifest,
    key,
    parent: answer.parent,
    ...(answer.manifest.fk ? { fk: answer.manifest.fk } : {}),
  };
}

/** Read a folder from the server and open it (throws 'no_key', 'not_found', 'locked', …). */
export async function readFolder(owner: string, folder: string, options: { depth?: number; fresh?: boolean } = {}): Promise<FolderView> {
  if (!options.fresh) {
    const known = knownView(owner, folder);
    if (known) return known;
  }
  const lib = await e2eeLib();
  if (lib.e2ee.state.value !== 'on') throw new Error('locked');
  const answer = await getFolder(owner, folder);
  const { key, manifest } = await openWithKeys(lib, owner, folder, answer, options.depth ?? 0);
  const view = viewOf(owner, folder, answer, key, manifest);
  folderSignal(owner, folder).value = { status: 'ready', view };
  return view;
}

function lockedReason(state: string): 'off' | 'pending' | 'locked' {
  if (state === 'off' || state === 'disabled') return 'off';
  return state === 'pending' ? 'pending' : 'locked';
}

/** Load a folder into its signal, saying why when it can't be shown. */
export async function loadFolder(owner: string, folder: string): Promise<void> {
  const state = folderSignal(owner, folder);
  if (state.peek().status !== 'ready') state.value = { status: 'loading' };
  try {
    const lib = await e2eeLib();
    const now = lib.e2ee.state.value;
    if (now !== 'on') {
      state.value = { status: 'locked', reason: lockedReason(now) };
      return;
    }
    if (folder === ROOT && owner === me()) await ensureRoot();
    await readFolder(owner, folder, { fresh: true });
  } catch (error) {
    const code = codeOf(error);
    if (code === 'not_found') state.value = { status: 'missing' };
    else if (code === 'no_key' || code === 'not_member') state.value = { status: 'locked', reason: 'no_key' };
    else state.value = { status: 'error', code: code || 'failed' };
  }
}

/** The person's root folder, made the first time (its key sealed in their own space). */
export async function ensureRoot(): Promise<void> {
  const owner = me();
  try {
    await getFolder(owner, ROOT);
    return;
  } catch (error) {
    if (!(isCode(error, 'not_found'))) throw error;
  }
  const lib = await e2eeLib();
  const self = lib.space(selfSpace());
  await self.ensure();
  const key = newFolderKey();
  const sealedKey = await self.seal('vault:root:key', b64u(key));
  const box = await sealManifest(key, owner, { ...emptyManifest(ROOT, null, ''), rev: 1 });
  try {
    await putFolder(owner, ROOT, { baseRev: 0, manifest: box, key: sealedKey });
    keys.set(kid(owner, ROOT), key);
  } catch (error) {
    // Another tab made it first: use theirs.
    if (!(isCode(error, 'stale_rev'))) throw error;
  }
}

/**
 * Change a folder list of the person's own: read again, merge and retry when
 * someone wrote first. Resolves with the list as saved.
 */
export async function changeFolder(folder: string, change: Change, options: { fk?: string | null; key?: Uint8Array } = {}): Promise<FolderView> {
  const owner = me();
  let view = knownView(owner, folder) ?? (await readFolder(owner, folder, { fresh: true }));
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const next: Manifest = { ...change(view.manifest), rev: view.rev + 1 };
    const key = options.key ?? view.key;
    const fk = options.fk === null ? undefined : (options.fk ?? view.fk);
    const box = await sealManifest(key, owner, next, fk);
    try {
      const { rev } = await putFolder(owner, folder, { baseRev: view.rev, manifest: box });
      if (options.key) keys.set(kid(owner, folder), options.key);
      const saved: FolderView = { ...view, rev, manifest: { ...next, rev }, key, ...(fk ? { fk } : {}) };
      if (!fk) delete (saved as { fk?: string }).fk;
      folderSignal(owner, folder).value = { status: 'ready', view: saved };
      return saved;
    } catch (error) {
      if (!(isCode(error, 'stale_rev'))) throw error;
      view = await readFolder(owner, folder, { fresh: true });
    }
  }
  throw new Error('stale_rev');
}

/** A new folder in `parent`; its id. */
export async function makeFolder(parent: string, name: string): Promise<string> {
  const owner = me();
  const id = newId();
  const key = newFolderKey();
  const clean = name.trim() || 'Folder';
  const box = await sealManifest(key, owner, { ...emptyManifest(id, parent, clean), rev: 1 });
  await putFolder(owner, id, { baseRev: 0, manifest: box, parent });
  keys.set(kid(owner, id), key);
  const entry: FolderEntry = { kind: 'folder', name: clean, key: b64u(key) };
  try {
    await changeFolder(parent, (manifest) => ({ ...manifest, entries: { ...manifest.entries, [id]: entry } }));
  } catch (error) {
    await dropFolder(owner, id).catch(() => undefined);
    throw error;
  }
  return id;
}

/** Delete a folder of the person's own with everything in it, then its entry in `parent`. */
export async function deleteFolderTree(folder: string, parent: string): Promise<void> {
  const owner = me();
  const view = await readFolder(owner, folder, { fresh: true });
  const objects: string[] = [];
  for (const [id, entry] of Object.entries(view.manifest.entries)) {
    if (entry.kind === 'folder') await deleteFolderTree(id, folder);
    else {
      objects.push(id);
      if (entry.thumb) objects.push(entry.thumb);
    }
  }
  await deleteObjects(folder, objects);
  const lib = await e2eeLib();
  await lib.search.removeSpace(spaceOf(owner, folder)).catch(() => undefined);
  try {
    await dropFolder(owner, folder);
  } catch (error) {
    if (!(isCode(error, 'not_found'))) throw error;
  }
  keys.delete(kid(owner, folder));
  views.delete(kid(owner, folder));
  await changeFolder(parent, (manifest) => {
    const entries = { ...manifest.entries };
    delete entries[folder];
    return { ...manifest, entries };
  });
}

// --------------------------------------------------------------------------- shared with me

/** A folder someone shared with this person (GET /api/keys/vault-shared): a pointer, no name. */
export interface SharedRow {
  readonly owner: string;
  readonly folder: string;
  readonly rev: number;
  readonly addedAt: number;
}

/** Folders other people shared with this person, newest first (at most 500). */
export async function listSharedWithMe(): Promise<SharedRow[]> {
  const answer = await call<{ folders?: readonly Partial<SharedRow>[] }>('GET', '/api/keys/vault-shared');
  return (answer.folders ?? []).flatMap((row) =>
    typeof row.owner === 'string' && typeof row.folder === 'string'
      ? [{ owner: row.owner, folder: row.folder, rev: Number(row.rev) || 0, addedAt: Number(row.addedAt) || 0 }]
      : [],
  );
}

/**
 * Folder names by owner/folder@rev, opened on this device. Kept in memory only:
 * the names are encrypted, so they never go to storage in the clear.
 */
const sharedNames = new Map<string, string>();
const nameKey = (row: SharedRow) => `${row.owner}/${row.folder}@${row.rev}`;

/** The name already opened for this row's rev, or null. */
export function knownSharedName(row: SharedRow): string | null {
  return sharedNames.get(nameKey(row)) ?? null;
}

/** A shared folder's name: its list read and opened once per rev. */
export async function sharedName(row: SharedRow): Promise<string> {
  const known = knownSharedName(row);
  if (known !== null) return known;
  const view = await readFolder(row.owner, row.folder, { fresh: true });
  sharedNames.set(nameKey(row), view.manifest.name);
  return view.manifest.name;
}

/** Tests: forget every folder and key this tab knows. */
export function resetVaultForTests(): void {
  keys.clear();
  views.clear();
  sharedNames.clear();
  settling = null;
}
