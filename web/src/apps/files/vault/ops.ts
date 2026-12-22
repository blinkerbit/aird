// What people do with Encrypted storage's files, all in the browser: upload
// (encrypted slice by slice, ranged with resume), download (decrypted part by
// part), read for viewing, thumbnails made here and stored encrypted beside
// the file, text for this device's search, edits, Move in and Move out.
import { getEngine } from '@engine';
import { decryptBlob, decryptRange } from '@lib/e2ee/files/decrypt';
import { encryptFile } from '@lib/e2ee/files/encrypt';
import { cipherSizeOf, SEG } from '@lib/e2ee/files/format';
import { encodePath, parentPath } from '@lib/files';
import { transferEngine } from '../data/transfers';
import { invalidate } from '../data/folders';
import { deleteEntries } from '../data/api';
import {
  changeFolder,
  deleteObjects,
  e2eeLib,
  me,
  objectUrl,
  putSmallObject,
  readFolder,
  type FolderView,
} from './data';
import { docIdOf, hasWords, putDoc, retitle } from './feed';
import { addEntry, aesKey, containerKeyOf, newId, removeEntry, renameEntry, replaceObject, type FileEntry } from './model';
import { extractText } from './text';

/** Thumbnails are made for pictures up to this size. */
const THUMB_MAX_SOURCE = 60 * 1024 * 1024;
/** Text and PDFs up to this size go into this device's search. */
const INDEX_MAX_SOURCE = 30 * 1024 * 1024;
/** Uploads at once. */
const UPLOAD_LANES = 2;
/** Small objects (thumbnails, small edits) go in one request. */
const SMALL_OBJECT = 8 * 1024 * 1024;

export interface UploadReport {
  readonly done: number;
  readonly failed: number;
  readonly cancelled: number;
}

const isPicture = (type: string) => /^image\/(jpeg|png|webp|gif|bmp|avif)$/i.test(type);

/** A type for a file the browser didn't give one. */
export function typeOf(file: { readonly name: string; readonly type: string }): string {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const known: Record<string, string> = {
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    csv: 'text/csv',
    json: 'application/json',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    wav: 'audio/wav',
  };
  return known[ext] ?? 'application/octet-stream';
}

async function makeThumbObject(view: FolderView, file: Blob, key: CryptoKey): Promise<string | null> {
  try {
    const lib = await e2eeLib();
    const picture = await lib.makeThumb(file);
    if (!picture) return null;
    const encrypted = encryptFile(picture, key);
    const id = newId();
    await putSmallObject(view.folder, id, await encrypted.slice(0, encrypted.size));
    return id;
  } catch {
    return null;
  }
}

/** Upload one file into a folder of the person's own; the new entry's id, or null when it didn't go up. */
type Outcome = 'done' | 'failed' | 'cancelled';

async function uploadOne(folder: string, file: File, name = file.name): Promise<{ id: string | null; outcome: Outcome }> {
  const view = await readFolder(me(), folder);
  const key = await aesKey(view.key);
  const id = newId();
  const encrypted = encryptFile(file, key);
  const engine = await transferEngine();
  const where = view.manifest.name || '🔒';
  const outcome = await engine.uploadEncrypted({ cipher: encrypted, folder: `.aird-vault/${folder}`, name: `${id}.e2e`, label: name, where });
  if (outcome !== 'done') return { id: null, outcome };
  const type = typeOf(file);
  const thumb = isPicture(type) && file.size <= THUMB_MAX_SOURCE ? await makeThumbObject(view, file, key) : null;
  // Its words for this device's search (null: none read here; other devices read them in their walk).
  let words: string | null = null;
  if (file.size <= INDEX_MAX_SOURCE && hasWords({ name, type })) words = await extractText(file, type).catch(() => null);
  const entry: FileEntry = { kind: 'file', name, type, size: file.size, mtime: file.lastModified || Date.now(), thumb, text: Boolean(words), kg: view.manifest.gen ?? 0 };
  try {
    const saved = await changeFolder(folder, addEntry(id, entry));
    const kept = saved.manifest.entries[id];
    await putDoc(saved, id, kept?.kind === 'file' ? kept : entry, words).catch(() => undefined);
  } catch (error) {
    await deleteObjects(folder, thumb ? [id, thumb] : [id]);
    throw error;
  }
  return { id, outcome };
}

/** Upload files into a folder of the person's own, a couple at a time. */
export async function uploadFiles(folder: string, files: readonly File[]): Promise<UploadReport> {
  let next = 0;
  const report = { done: 0, failed: 0, cancelled: 0 };
  const lane = async () => {
    while (next < files.length) {
      const file = files[next++];
      if (!file) continue;
      try {
        const { outcome } = await uploadOne(folder, file);
        report[outcome] += 1;
      } catch {
        report.failed += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_LANES, files.length) }, lane));
  return report;
}

// --------------------------------------------------------------------------- reading

/** The key an entry's object opens with. */
export function keyOf(view: FolderView, entry: FileEntry): Promise<CryptoKey> {
  return aesKey(containerKeyOf(view.manifest, entry, view.key));
}

/** Fetch ciphertext bytes [a, b] (inclusive) of an object. */
export function cipherFetcher(url: string): (a: number, b: number) => Promise<Uint8Array> {
  return async (a, b) => {
    const blob = await getEngine().http.get<Blob>(url, { headers: { Range: `bytes=${a}-${b}` }, expect: 'blob', timeoutMs: 0 });
    // A server that ignored Range sent the whole object.
    const part = blob.size > b - a + 1 ? blob.slice(a, b + 1) : blob;
    return new Uint8Array(await part.arrayBuffer());
  };
}

/** A file's plaintext as a Blob (for viewing, editing, zips and Move out). */
export async function readFile(view: FolderView, id: string, onProgress?: (loaded: number, total: number) => void): Promise<Blob> {
  const entry = view.manifest.entries[id];
  if (entry?.kind !== 'file') throw new Error('not_found');
  const key = await keyOf(view, entry);
  const blob = await getEngine().http.request<Blob>(objectUrl(view.owner, view.folder, id), {
    expect: 'blob',
    timeoutMs: 0,
    ...(onProgress ? { onProgress: (loaded: number) => onProgress(loaded, cipherSizeOf(entry.size)) } : {}),
  });
  return decryptBlob(blob, key, entry.type);
}

/** A thumbnail's picture. */
export async function readThumb(view: FolderView, entry: FileEntry): Promise<Blob | null> {
  if (!entry.thumb) return null;
  const key = await keyOf(view, entry);
  const blob = await getEngine().http.request<Blob>(objectUrl(view.owner, view.folder, entry.thumb), { expect: 'blob', cache: 'force-cache' });
  return decryptBlob(blob, key, 'image/webp');
}

/** Download a file into the browser's downloads, decrypted part by part; shows in the transfers panel. */
export async function downloadEntry(view: FolderView, id: string): Promise<'done' | 'failed' | 'cancelled'> {
  const entry = view.manifest.entries[id];
  if (entry?.kind !== 'file') return 'failed';
  const key = await keyOf(view, entry);
  const size = cipherSizeOf(entry.size);
  const engine = await transferEngine();
  const result = await engine.downloadDecrypted({
    url: objectUrl(view.owner, view.folder, id),
    plainSize: entry.size,
    segment: SEG,
    name: entry.name,
    where: view.manifest.name,
    read: (a, b, fetchCipher) => decryptRange(fetchCipher, size, key, a, b),
  });
  return result.outcome;
}

// --------------------------------------------------------------------------- changes

/** Take a file out of its folder list, then delete its objects and its search entry. */
export async function deleteFile(folder: string, id: string): Promise<void> {
  const view = await readFolder(me(), folder);
  const entry = view.manifest.entries[id];
  await changeFolder(folder, removeEntry(id));
  if (entry?.kind === 'file') {
    await deleteObjects(folder, entry.thumb ? [id, entry.thumb] : [id]);
    const lib = await e2eeLib();
    await lib.search.remove(docIdOf(me(), folder, id)).catch(() => undefined);
  }
}

export async function renameItem(folder: string, id: string, name: string): Promise<void> {
  const saved = await changeFolder(folder, renameEntry(id, name));
  const entry = saved.manifest.entries[id];
  if (entry?.kind === 'folder') {
    // The folder's own list carries its name too (shown to the people it's shared with).
    await changeFolder(id, (manifest) => ({ ...manifest, name: entry.name })).catch(() => undefined);
  } else if (entry?.kind === 'file') {
    // Search finds it by its new name, and still by its words.
    await retitle(saved, id, entry).catch(() => undefined);
  }
}

/** Save new text for a file: a new object, swapped in, then the old one deleted. */
export async function saveText(folder: string, id: string, text: string): Promise<void> {
  const view = await readFolder(me(), folder, { fresh: true });
  const entry = view.manifest.entries[id];
  if (entry?.kind !== 'file') throw new Error('not_found');
  const blob = new Blob([text], { type: entry.type || 'text/plain' });
  const key = await aesKey(view.key);
  const encrypted = encryptFile(blob, key);
  const fresh = newId();
  if (encrypted.size <= SMALL_OBJECT) {
    await putSmallObject(folder, fresh, await encrypted.slice(0, encrypted.size));
  } else {
    const engine = await transferEngine();
    const outcome = await engine.uploadEncrypted({ cipher: encrypted, folder: `.aird-vault/${folder}`, name: `${fresh}.e2e`, label: entry.name, where: view.manifest.name });
    if (outcome !== 'done') throw new Error(outcome);
  }
  const next: FileEntry = { ...entry, size: blob.size, mtime: Date.now(), text: true, kg: view.manifest.gen ?? 0 };
  let saved: FolderView;
  try {
    saved = await changeFolder(folder, replaceObject(id, fresh, next));
  } catch (error) {
    await deleteObjects(folder, [fresh]);
    throw error;
  }
  await deleteObjects(folder, [id]);
  const lib = await e2eeLib();
  await lib.search.remove(docIdOf(me(), folder, id)).catch(() => undefined);
  const kept = saved.manifest.entries[fresh];
  if (kept?.kind === 'file') await putDoc(saved, fresh, kept, text.slice(0, 1_000_000)).catch(() => undefined);
}

export interface MovePlain {
  /** The plain file's browse path. */
  readonly path: string;
  readonly name: string;
  readonly size: number;
}

/**
 * Move plain files into Encrypted storage: each is read, encrypted and
 * uploaded, and its plain copy is deleted only once the folder list holds it.
 * The ones that made it in.
 */
export async function moveIn(folder: string, items: readonly MovePlain[]): Promise<readonly string[]> {
  const moved: string[] = [];
  for (const item of items) {
    try {
      const blob = await getEngine().http.request<Blob>(`/files/${encodePath(item.path)}`, { query: { download: '1' }, expect: 'blob', timeoutMs: 0 });
      const file = new File([blob], item.name, { type: blob.type });
      const { id } = await uploadOne(folder, file, item.name);
      if (!id) continue;
      const [result] = await deleteEntries([item.path]);
      if (result?.ok) moved.push(item.path);
    } catch {
      // This one stays where it was (its plain copy is deleted only after it is in); go on with the rest.
    }
  }
  if (moved.length) invalidate([...new Set(moved.map((path) => parentPath(path)))]);
  return moved;
}

/** Move a file out to a plain folder: decrypted, uploaded there, then taken out of Encrypted storage. */
export async function moveOut(folder: string, id: string, plainFolder: string): Promise<'done' | 'failed' | 'cancelled'> {
  const view = await readFolder(me(), folder, { fresh: true });
  const entry = view.manifest.entries[id];
  if (entry?.kind !== 'file') return 'failed';
  const blob = await readFile(view, id);
  const engine = await transferEngine();
  const outcome = await engine.upload({ file: new File([blob], entry.name, { type: entry.type }), folder: plainFolder, name: entry.name });
  if (outcome !== 'done') return outcome;
  invalidate([plainFolder]);
  await deleteFile(folder, id);
  return 'done';
}
