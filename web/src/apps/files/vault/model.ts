// Encrypted storage's folder lists (docs/e2ee-format.md §7.3), as the browser
// keeps them. The server holds each folder as a sealed box and only checks
// its rev; names, sizes, types and keys are inside the box.
//
//   manifest {v:1, folder, parent, name, rev, gen?, entries, keys}
//   entry    {kind:'file', name, type, size, mtime, thumb, text, kg?}
//          | {kind:'folder', name, key}
//   box      {v:1, iv, ct, fk?}   aead(folderKey, iv, canon(manifest), L('manifest|owner|folder'))
//
// `gen` is the folder key's generation (0 until the folder is re-keyed after
// someone was taken off it); a file whose `kg` is older opens with that
// generation's key from `keys`. `fk` is the folder key sealed in the folder's
// space (vault:<owner>/<folder>), for the people it is shared with.
import { aeadOpen, aeadSeal, importAesKey } from '@lib/e2ee/crypto/aead';
import { b64u, fromB64u, fromUtf8, utf8 } from '@lib/e2ee/crypto/bytes';
import { canon } from '@lib/e2ee/crypto/canon';
import { L } from '@lib/e2ee/crypto/label';
import { randomBytes } from '@lib/e2ee/crypto/random';

export const VAULT_TOP = '.aird-vault';
export const ROOT = 'root';
const ID = /^[A-Za-z0-9_-]{22}$/;

export interface FileEntry {
  readonly kind: 'file';
  readonly name: string;
  readonly type: string;
  /** Plaintext bytes. */
  readonly size: number;
  readonly mtime: number;
  /** The thumbnail's object id (an encrypted WebP or JPEG in the same folder). */
  readonly thumb: string | null;
  /** Whether its text went into this device's search. */
  readonly text: boolean;
  /** The folder key generation it was encrypted under (absent: `gen`). */
  readonly kg?: number;
}

export interface FolderEntry {
  readonly kind: 'folder';
  readonly name: string;
  /** b64u folder key of the subfolder. */
  readonly key: string;
  /** Its key before it was re-keyed, while the subfolder is being written again. */
  readonly prev?: string;
}

export type Entry = FileEntry | FolderEntry;

export interface Manifest {
  readonly v: 1;
  readonly folder: string;
  readonly parent: string | null;
  readonly name: string;
  readonly rev: number;
  readonly gen?: number;
  readonly entries: Readonly<Record<string, Entry>>;
  readonly keys: readonly { readonly epoch: number; readonly key: string }[];
}

export interface Box {
  readonly v: 1;
  readonly iv: string;
  readonly ct: string;
  readonly fk?: string;
}

/** A new object or folder id: 16 random bytes, b64u (22 characters). */
export function newId(): string {
  return b64u(randomBytes(16));
}

export const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
export const isFolderId = (value: unknown): value is string => value === ROOT || isId(value);

/** A new random folder key (32 bytes). */
export function newFolderKey(): Uint8Array<ArrayBuffer> {
  return randomBytes(32);
}

export function emptyManifest(folder: string, parent: string | null, name: string): Manifest {
  return { v: 1, folder, parent, name, rev: 0, gen: 0, entries: {}, keys: [] };
}

const manifestAad = (owner: string, folder: string) => L(`manifest|${owner}|${folder}`);

/** The sealed box the server keeps for `manifest`. */
export async function sealManifest(folderKey: Uint8Array, owner: string, manifest: Manifest, fk?: string): Promise<Box> {
  const iv = randomBytes(12);
  const ct = await aeadSeal(folderKey, iv, utf8(canon(manifest)), manifestAad(owner, manifest.folder));
  return fk ? { v: 1, iv: b64u(iv), ct: b64u(ct), fk } : { v: 1, iv: b64u(iv), ct: b64u(ct) };
}

/** The folder list inside `box` (throws when the key doesn't open it or it isn't a folder list). */
export async function openManifest(folderKey: Uint8Array, owner: string, folder: string, box: unknown): Promise<Manifest> {
  const raw = box as Partial<Box> | null;
  if (!raw || raw.v !== 1) throw new Error('bad_manifest');
  const plain = await aeadOpen(folderKey, fromB64u(raw.iv, 12), fromB64u(raw.ct), manifestAad(owner, folder));
  return checkManifest(JSON.parse(fromUtf8(plain)), folder);
}

function str(value: unknown, max = 1024): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function checkEntry(value: unknown): Entry | null {
  const raw = value as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') return null;
  const name = str(raw['name'], 255);
  if (!name) return null;
  if (raw['kind'] === 'folder') {
    const key = str(raw['key'], 64);
    const prev = str(raw['prev'], 64);
    if (!key) return null;
    return prev ? { kind: 'folder', name, key, prev } : { kind: 'folder', name, key };
  }
  if (raw['kind'] !== 'file') return null;
  const kg = raw['kg'];
  return {
    kind: 'file',
    name,
    type: str(raw['type'], 255),
    size: count(raw['size']),
    mtime: count(raw['mtime']),
    thumb: isId(raw['thumb']) ? raw['thumb'] : null,
    text: raw['text'] === true,
    ...(typeof kg === 'number' && Number.isSafeInteger(kg) && kg >= 0 ? { kg } : {}),
  };
}

/** A folder list as read, keeping only what it should hold. */
export function checkManifest(value: unknown, folder: string): Manifest {
  const raw = value as Record<string, unknown> | null;
  if (!raw || raw['v'] !== 1 || raw['folder'] !== folder) throw new Error('bad_manifest');
  const entries: Record<string, Entry> = {};
  const rawEntries = raw['entries'];
  if (rawEntries && typeof rawEntries === 'object') {
    for (const [id, entry] of Object.entries(rawEntries as Record<string, unknown>)) {
      const checked = isId(id) ? checkEntry(entry) : null;
      if (checked) entries[id] = checked;
    }
  }
  const keys = Array.isArray(raw['keys'])
    ? (raw['keys'] as unknown[]).flatMap((item) => {
        const k = item as Record<string, unknown> | null;
        return k && typeof k['epoch'] === 'number' && typeof k['key'] === 'string' ? [{ epoch: k['epoch'], key: k['key'] }] : [];
      })
    : [];
  const parent = raw['parent'];
  return {
    v: 1,
    folder,
    parent: isFolderId(parent) ? parent : null,
    name: str(raw['name'], 255),
    rev: count(raw['rev']),
    gen: count(raw['gen']),
    entries,
    keys,
  };
}

/** The raw key a file entry's object opens with: the folder key, or an older generation's. */
export function containerKeyOf(manifest: Manifest, entry: FileEntry, folderKey: Uint8Array): Uint8Array {
  const gen = manifest.gen ?? 0;
  if (entry.kg === undefined || entry.kg === gen) return folderKey;
  const old = manifest.keys.find((item) => item.epoch === entry.kg);
  if (!old) throw new Error('no_key');
  return fromB64u(old.key, 32);
}

/** The key as WebCrypto wants it, for the format's file functions. */
export function aesKey(raw: Uint8Array, extractable = false): Promise<CryptoKey> {
  return importAesKey(raw, ['encrypt', 'decrypt'], extractable);
}

// --------------------------------------------------------------------------- changes

/** A change to a folder list, applied again to the newest one when someone else wrote first. */
export type Change = (manifest: Manifest) => Manifest;

export function withEntries(manifest: Manifest, change: (entries: Record<string, Entry>) => void): Manifest {
  const entries = { ...manifest.entries };
  change(entries);
  return { ...manifest, entries };
}

/** `name`, or `name (2).ext`… so no two entries of the folder share a name. */
export function uniqueName(manifest: Manifest, name: string, except?: string): string {
  const taken = new Set(
    Object.entries(manifest.entries)
      .filter(([id]) => id !== except)
      .map(([, entry]) => entry.name.toLowerCase()),
  );
  const clean = name.replace(/[\\/]/g, '_').trim() || 'file';
  if (!taken.has(clean.toLowerCase())) return clean;
  const dot = clean.lastIndexOf('.');
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '';
  for (let n = 2; n < 10_000; n++) {
    const next = `${stem} (${n})${ext}`;
    if (!taken.has(next.toLowerCase())) return next;
  }
  return `${stem} (${newId().slice(0, 6)})${ext}`;
}

export const addEntry = (id: string, entry: Entry): Change => (manifest) =>
  withEntries(manifest, (entries) => {
    entries[id] = { ...entry, name: uniqueName(manifest, entry.name, id) };
  });

export const removeEntry = (id: string): Change => (manifest) =>
  withEntries(manifest, (entries) => {
    delete entries[id];
  });

export const renameEntry = (id: string, name: string): Change => (manifest) =>
  withEntries(manifest, (entries) => {
    const entry = entries[id];
    if (entry) entries[id] = { ...entry, name: uniqueName(manifest, name, id) };
  });

/** Swap a file's object for a new one (an edit), keeping its place and name. */
export const replaceObject = (oldId: string, newId: string, entry: FileEntry): Change => (manifest) =>
  withEntries(manifest, (entries) => {
    const before = entries[oldId];
    delete entries[oldId];
    entries[newId] = { ...entry, name: before?.name ?? entry.name };
  });

/** Every object a folder list points at (files and their thumbnails). */
export function objectsOf(manifest: Manifest): string[] {
  const out: string[] = [];
  for (const [id, entry] of Object.entries(manifest.entries)) {
    if (entry.kind !== 'file') continue;
    out.push(id);
    if (entry.thumb) out.push(entry.thumb);
  }
  return out;
}

/** Entries as a list: folders first, then by name. */
export function sortedEntries(manifest: Manifest): readonly { readonly id: string; readonly entry: Entry }[] {
  return Object.entries(manifest.entries)
    .map(([id, entry]) => ({ id, entry }))
    .sort((a, b) => {
      if (a.entry.kind !== b.entry.kind) return a.entry.kind === 'folder' ? -1 : 1;
      return a.entry.name.localeCompare(b.entry.name, undefined, { numeric: true, sensitivity: 'base' });
    });
}

// --------------------------------------------------------------------------- paths

/** Where a folder or file of Encrypted storage is in the app: /files/.aird-vault[/@owner]/<folder>[/<object>]. */
export interface VaultPlace {
  /** The folder's owner; '' for the person's own. */
  readonly owner: string;
  /** '' for the top (the person's root folder and folders shared with them). */
  readonly folder: string;
  readonly object: string;
}

/** The place a browse path names, or null when it isn't in Encrypted storage. */
export function vaultPlace(path: string): VaultPlace | null {
  const parts = path.split('/').filter(Boolean);
  if (parts[0] !== VAULT_TOP) return null;
  let rest = parts.slice(1);
  let owner = '';
  if (rest[0]?.startsWith('@')) {
    owner = rest[0].slice(1);
    rest = rest.slice(1);
  }
  const folder = rest[0] ?? '';
  const object = rest[1] ?? '';
  if ((folder && !isFolderId(folder)) || (object && !isId(object)) || rest.length > 2) return { owner, folder: '', object: '' };
  return { owner, folder, object };
}

/** The app path of a place (no leading slash, as Files' paths). */
export function vaultPath(place: Partial<VaultPlace>): string {
  const parts = [VAULT_TOP];
  if (place.owner) parts.push(`@${place.owner}`);
  if (place.folder) parts.push(place.folder);
  if (place.folder && place.object) parts.push(place.object);
  return parts.join('/');
}

/** The server's browse path of an object of the person's own (for uploads and /files downloads). */
export const objectRel = (folder: string, object: string) => `${VAULT_TOP}/${folder}/${object}.e2e`;
