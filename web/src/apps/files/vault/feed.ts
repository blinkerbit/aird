// Encrypted storage in this device's search. The server can't read the files,
// so every device indexes them itself: on upload (./ops), when a file is
// opened or previewed here (./VaultViewer), when a folder is shown
// (./VaultScreen), and by the background walk (./catchup) for the rest.
//
// One document per file, kind 'vault', id `vault:<owner>/<folder>/<object>`,
// in the folder's space (vault:<owner>/<folder>): its title is the file's
// name; its text is the name, then, once the words of a text file or PDF were
// read on this device, a newline and those words. A document whose text is
// only the name still wants its words.
import { vaultDoc, vaultDocsIn } from '@lib/e2ee/search/vault';
import type { SearchDoc } from '@lib/e2ee/types';
import { encodePath } from '@lib/files';
import { e2eeLib, me, spaceOf, type FolderView } from './data';
import { vaultPath, type FileEntry } from './model';
import { extractText, isTextLike } from './text';

export const VAULT_KIND = 'vault';
/** PDFs opened here give their words up to this size (as on upload); text files their first megabyte. */
const VIEW_PDF_MAX = 30 * 1024 * 1024;
/** Documents put between two pauses while a folder's names are brought up to date. */
const NAMES_PER_BREATH = 25;

export const docIdOf = (owner: string, folder: string, object: string) => `vault:${owner}/${folder}/${object}`;

/** The object id of one of this folder's documents ('' for another folder's). */
function objectOfDoc(view: FolderView, id: string): string {
  const prefix = docIdOf(view.owner, view.folder, '');
  return id.startsWith(prefix) ? id.slice(prefix.length) : '';
}

/** Whether a file has words for search: text files and PDFs. */
export function hasWords(entry: Pick<FileEntry, 'name' | 'type'>): boolean {
  return entry.type === 'application/pdf' || isTextLike(entry.name, entry.type);
}

/** The words a document holds after the name, or null when only the name went in. */
export function wordsIn(doc: SearchDoc): string | null {
  const title = doc.title ?? '';
  return doc.text.startsWith(`${title}\n`) ? doc.text.slice(title.length + 1) : null;
}

/**
 * One change at a time per document on this page: an upload putting a file's
 * words and a folder being shown putting its names must not undo each other.
 */
const queues = new Map<string, Promise<unknown>>();

function inTurn<T>(doc: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(doc) ?? Promise.resolve()).then(work, work);
  const tail = next.catch(() => undefined);
  queues.set(doc, tail);
  void tail.then(() => {
    if (queues.get(doc) === tail) queues.delete(doc);
  });
  return next;
}

async function put(view: FolderView, id: string, entry: FileEntry, words: string | null): Promise<void> {
  const lib = await e2eeLib();
  await lib.search.put({
    id: docIdOf(view.owner, view.folder, id),
    space: spaceOf(view.owner, view.folder),
    kind: VAULT_KIND,
    title: entry.name,
    text: words === null ? entry.name : `${entry.name}\n${words}`,
    at: entry.mtime || Date.now(),
    url: `/files/${encodePath(vaultPath({ owner: view.owner === me() ? '' : view.owner, folder: view.folder, object: id }))}`,
  });
}

/** Put a file's document: its name, and the words read from it (null: the name only, for now). */
export function putDoc(view: FolderView, id: string, entry: FileEntry, words: string | null): Promise<void> {
  return inTurn(docIdOf(view.owner, view.folder, id), () => put(view, id, entry, words));
}

/** What this device's search holds for a file (null: nothing, or it can't be read). */
export function docOf(view: FolderView, id: string): Promise<SearchDoc | null> {
  return vaultDoc(docIdOf(view.owner, view.folder, id)).catch(() => null);
}

/**
 * A file by its name as it is now: its document goes in (by name) when it
 * is missing, or takes the new name (keeping its words) when it was renamed.
 * True when it put one.
 */
export function nameDoc(view: FolderView, id: string, entry: FileEntry): Promise<boolean> {
  return inTurn(docIdOf(view.owner, view.folder, id), async () => {
    const doc = await docOf(view, id);
    if (doc?.title === entry.name) return false;
    await put(view, id, entry, doc ? wordsIn(doc) : null);
    return true;
  });
}

/** A renamed file: its document takes the new name and keeps the words it had. */
export async function retitle(view: FolderView, id: string, entry: FileEntry): Promise<void> {
  await nameDoc(view, id, entry);
}

/**
 * A file opened or previewed here: its words go into this device's search,
 * unless they are there already. True when it put them; never throws.
 */
export async function feedOnView(view: FolderView, id: string, entry: FileEntry, plain: Blob): Promise<boolean> {
  try {
    if (!hasWords(entry) || (entry.type === 'application/pdf' && plain.size > VIEW_PDF_MAX)) return false;
    const doc = await docOf(view, id);
    if (doc && doc.title === entry.name && wordsIn(doc) !== null) return false;
    const words = await extractText(plain, entry.type);
    await putDoc(view, id, entry, words);
    return true;
  } catch {
    return false;
  }
}

/** The documents of files no longer in the folder leave search; how many left. */
export async function dropGone(view: FolderView): Promise<number> {
  const lib = await e2eeLib();
  let dropped = 0;
  for (const doc of await vaultDocsIn(spaceOf(view.owner, view.folder))) {
    const object = objectOfDoc(view, doc.id);
    if (view.manifest.entries[object]?.kind === 'file') continue;
    await lib.search.remove(doc.id);
    dropped += 1;
  }
  return dropped;
}

export interface NameSync {
  /** Documents put (missing or renamed). */
  readonly named: number;
  /** Documents dropped (files gone). */
  readonly dropped: number;
}

const breath = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * A folder's names as this device last saw them: files gone leave search,
 * new ones go in by name, renamed ones take their new name (keeping their
 * words). Reads no file. Never throws.
 */
export async function syncNames(view: FolderView): Promise<NameSync> {
  let named = 0;
  let dropped = 0;
  try {
    dropped = await dropGone(view);
    for (const [id, entry] of Object.entries(view.manifest.entries)) {
      if (entry.kind !== 'file' || !(await nameDoc(view, id, entry))) continue;
      named += 1;
      if (named % NAMES_PER_BREATH === 0) await breath();
    }
  } catch {
    // The index can't be used on this device: search simply finds less.
  }
  return { named, dropped };
}
