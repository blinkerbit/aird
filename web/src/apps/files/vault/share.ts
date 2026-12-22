// Sharing Encrypted storage: with Aird people (folder members) and with guest
// links (/v/<id>#…), as docs/e2ee-format.md §7.4 and docs/build-notes/e2ee-built-F.md say.
//
// People: the folder becomes the space vault:<owner>/<folder>; its folder key
// is sealed in that space as the box's `fk`, so the people in it open the
// folder (and, through its entries, the folders inside it). Taking someone
// off makes a new folder key: older files keep the old one in `keys`.
//
// Guest links, link format v1 (the guest page in web/src/public/vault reads it):
//   https://<host>/v/<id>#k=<key>&n=<note>            or  #p=<salt>.<sealed key>.<iv>&n=<note>
//   n = iv(12) || aead(key, iv, JSON note, L('vault-link|' + id))
//   note = {v:1, owner, folder, name}                  a whole folder: key is the folder key
//        | {v:1, owner, folder, name, files:[{id, name, type, size, key, thumb?:{id, key}}]}
//                                                      chosen files: key is a new link key, each file's own key in the note
//   p: the key sealed with Argon2id(password, salt): aead(pk, iv, key, L('vault-link-pw|' + id))
import { aeadSeal } from '@lib/e2ee/crypto/aead';
import { b64u, concat, utf8 } from '@lib/e2ee/crypto/bytes';
import { L } from '@lib/e2ee/crypto/label';
import { randomBytes } from '@lib/e2ee/crypto/random';
import { fileKeyOf } from '@lib/e2ee/files/decrypt';
import { HEADER_BYTES } from '@lib/e2ee/files/format';
import {
  addMember,
  changeFolder,
  createLink,
  e2eeLib,
  listMembers,
  me,
  objectUrl,
  readFolder,
  removeMember,
  spaceOf,
  type FolderView,
} from './data';
import { aesKey, containerKeyOf, newFolderKey, ROOT, type Entry, type Manifest } from './model';
import { cipherFetcher } from './ops';

/** Files a chosen-files link holds at most (its note travels in the link). */
export const LINK_MAX_FILES = 50;

export interface LinkNoteFile {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly key: string;
  readonly thumb?: { readonly id: string; readonly key: string };
}

export interface LinkNote {
  readonly v: 1;
  readonly owner: string;
  readonly folder: string;
  readonly name: string;
  readonly files?: readonly LinkNoteFile[];
}

export interface LinkArgon2 {
  readonly m: number;
  readonly t: number;
  readonly p: number;
}

/** The part after # of a guest link. */
export async function linkFragment(shareId: string, key: Uint8Array, note: LinkNote, password?: string, params?: LinkArgon2): Promise<string> {
  const iv = randomBytes(12);
  const sealedNote = await aeadSeal(key, iv, utf8(JSON.stringify(note)), L(`vault-link|${shareId}`));
  const n = b64u(concat(iv, sealedNote));
  if (!password) return `k=${b64u(key)}&n=${n}`;
  const argon = await import('@lib/e2ee/crypto/argon2');
  const salt = randomBytes(argon.ARGON2_SALT_BYTES);
  const passwordKey = await argon.argon2idHere(argon.passphraseBytes(password), salt, params ?? argon.ARGON2_PARAMS);
  const lockIv = randomBytes(12);
  const sealedKey = await aeadSeal(passwordKey, lockIv, key, L(`vault-link-pw|${shareId}`));
  passwordKey.fill(0);
  return `p=${b64u(salt)}.${b64u(sealedKey)}.${b64u(lockIv)}&n=${n}`;
}

export const linkUrl = (shareId: string, fragment: string) => `${location.origin}/v/${shareId}#${fragment}`;

/** One file's own key (raw, b64u), from its object's header. */
async function fileKeyText(view: FolderView, object: string, entry: Entry & { kind: 'file' }): Promise<string> {
  const header = await cipherFetcher(objectUrl(view.owner, view.folder, object))(0, HEADER_BYTES - 1);
  const key = await fileKeyOf(header, await aesKey(containerKeyOf(view.manifest, entry, view.key)));
  return b64u(new Uint8Array(await crypto.subtle.exportKey('raw', key)));
}

/** How many files a chosen-files link holds (its objects also list each file's thumbnail). */
export function linkFileCount(objects: readonly string[], entries: Manifest['entries']): number {
  const thumbs = new Set(Object.values(entries).flatMap((entry) => (entry.kind === 'file' && entry.thumb ? [entry.thumb] : [])));
  return objects.filter((id) => !thumbs.has(id)).length;
}

/** The objects a chosen-files link may fetch, and the note entries with each file's own key. */
async function chosenFiles(view: FolderView, files: readonly string[]): Promise<{ objects: string[]; notes: LinkNoteFile[] }> {
  const objects: string[] = [];
  const notes: LinkNoteFile[] = [];
  for (const id of files) {
    const entry = view.manifest.entries[id];
    if (entry?.kind !== 'file') continue;
    const key = await fileKeyText(view, id, entry);
    objects.push(id);
    let thumb: LinkNoteFile['thumb'];
    if (entry.thumb) {
      objects.push(entry.thumb);
      thumb = { id: entry.thumb, key: await fileKeyText(view, entry.thumb, entry) };
    }
    notes.push({ id, name: entry.name, type: entry.type, size: entry.size, key, ...(thumb ? { thumb } : {}) });
  }
  return { objects, notes };
}

export interface MadeLink {
  readonly id: string;
  readonly url: string;
}

/**
 * A guest link to a whole folder (`files` empty) or to some of its files.
 * `expiresAt` in ms, or null for no end.
 */
export async function makeLink(view: FolderView, files: readonly string[], options: { expiresAt: number | null; password?: string }): Promise<MadeLink> {
  if (files.length > LINK_MAX_FILES) throw new Error('too_many');
  const name = view.manifest.name;
  const base = { v: 1 as const, owner: view.owner, folder: view.folder, name };
  // A whole folder: the folder key opens its list, and the list every file in it.
  const chosen = files.length ? await chosenFiles(view, files) : null;
  const objects = chosen ? chosen.objects : '*';
  const noteFiles = chosen ? chosen.notes : null;
  const made = await createLink({ folderId: view.folder, objects, ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}) });
  const linkKey = noteFiles ? randomBytes(32) : view.key;
  const note: LinkNote = noteFiles ? { ...base, files: noteFiles } : base;
  const fragment = await linkFragment(made.id, linkKey, note, options.password || undefined);
  return { id: made.id, url: linkUrl(made.id, fragment) };
}

// --------------------------------------------------------------------------- people

export interface ShareState {
  readonly members: readonly string[];
  /** People who haven't turned encryption on yet: they get the folder once they do. */
  readonly waiting: readonly string[];
  /** Whether the folder key is in the space for them. */
  readonly sealed: boolean;
}

/** Seal the folder key in the folder's space when it has people and isn't sealed for the newest epoch. */
export async function syncShare(folder: string): Promise<ShareState> {
  const owner = me();
  const lib = await e2eeLib();
  const { members } = await listMembers(owner, folder);
  const view = await readFolder(owner, folder, { fresh: true });
  if (!members.length) {
    if (view.fk) await changeFolder(folder, (manifest) => manifest, { fk: null });
    return { members, waiting: [], sealed: false };
  }
  const handle = lib.space(spaceOf(owner, folder));
  await handle.refresh().catch(() => undefined);
  const ready = await handle.ensure().catch(() => false);
  const status = handle.status.peek() as { waiting?: readonly string[] } | null;
  const waiting = status?.waiting ?? [];
  if (!ready) return { members, waiting, sealed: false };
  const fk = await handle.seal('vault:key', b64u(view.key));
  await changeFolder(folder, (manifest) => manifest, { fk });
  return { members, waiting, sealed: true };
}

/** Share a folder of the person's own with an Aird person (not the root: share a folder inside it). */
export async function shareWith(folder: string, user: string): Promise<ShareState> {
  if (folder === ROOT) throw new Error('root');
  await addMember(me(), folder, user.trim());
  return syncShare(folder);
}

/** A re-keyed folder list: a new generation, the old key kept for the files made under it. */
export function rekeyed(manifest: Manifest, oldKey: Uint8Array): Manifest {
  const gen = manifest.gen ?? 0;
  const entries: Record<string, Entry> = {};
  for (const [id, entry] of Object.entries(manifest.entries)) entries[id] = entry.kind === 'file' && entry.kg === undefined ? { ...entry, kg: gen } : entry;
  return { ...manifest, gen: gen + 1, entries, keys: [...manifest.keys.filter((item) => item.epoch !== gen), { epoch: gen, key: b64u(oldKey) }] };
}

/**
 * Take someone off a folder: a new folder key, sealed for the people left,
 * so new files are out of their reach. The parent's entry learns the new
 * key first (keeping the old as `prev` until the folder is written).
 */
export async function unshareWith(folder: string, user: string): Promise<ShareState> {
  const owner = me();
  await removeMember(owner, folder, user);
  const view = await readFolder(owner, folder, { fresh: true });
  const parent = view.manifest.parent ?? view.parent;
  if (!parent) return syncShare(folder);
  const next = newFolderKey();
  const nextText = b64u(next);
  const oldText = b64u(view.key);
  await changeFolder(parent, (manifest) => {
    const entry = manifest.entries[folder];
    if (entry?.kind !== 'folder') return manifest;
    return { ...manifest, entries: { ...manifest.entries, [folder]: { ...entry, key: nextText, prev: oldText } } };
  });
  const lib = await e2eeLib();
  const { members } = await listMembers(owner, folder);
  let fk: string | null = null;
  if (members.length) {
    const handle = lib.space(spaceOf(owner, folder));
    await handle.refresh().catch(() => undefined);
    if (await handle.ensure().catch(() => false)) fk = await handle.seal('vault:key', nextText);
  }
  await changeFolder(folder, (manifest) => rekeyed(manifest, view.key), { key: next, fk });
  await changeFolder(parent, (manifest) => {
    const entry = manifest.entries[folder];
    if (entry?.kind !== 'folder') return manifest;
    return { ...manifest, entries: { ...manifest.entries, [folder]: { kind: 'folder', name: entry.name, key: nextText } } };
  });
  return { members, waiting: [], sealed: Boolean(fk) };
}
