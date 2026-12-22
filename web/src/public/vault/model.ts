// What a guest link opens, as the page shows it: the folder's or link's name
// and its files, each ready to read. Builds on the note in the link (link.ts),
// the server's listing (api.ts) and, for a whole folder, its sealed manifest.
import { cipherFetcher, type Listing } from './api';
import { CipherObject, containerKeyOf, CryptError, keyFor, openManifest, type FileEntry } from './crypt';
import type { Note } from './link';

export interface GuestItem {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  /** Plaintext bytes, as the sender's list says. */
  readonly size: number;
  readonly mtime: number | null;
  /** Null when the object is no longer on the server (or its key isn't known). */
  readonly object: CipherObject | null;
  readonly thumb: CipherObject | null;
}

export interface GuestFolder {
  readonly name: string;
  readonly items: readonly GuestItem[];
  /** Subfolders in the folder: a link serves one folder's files only. */
  readonly folders: number;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function sizes(listing: Listing): Map<string, number> {
  return new Map(listing.objects.map((item) => [item.id, item.size]));
}

async function selectedFiles(shareId: string, note: Note, listing: Listing): Promise<GuestFolder> {
  const listed = sizes(listing);
  const items = await Promise.all(
    (note.files ?? []).map(async (file): Promise<GuestItem> => {
      const size = listed.get(file.id);
      const thumbSize = file.thumb ? listed.get(file.thumb.id) : undefined;
      return {
        id: file.id,
        name: file.name,
        type: file.type,
        size: file.size,
        mtime: null,
        object: size === undefined ? null : new CipherObject(cipherFetcher(shareId, file.id), size, { file: await keyFor(file.key) }),
        thumb:
          file.thumb && thumbSize !== undefined
            ? new CipherObject(cipherFetcher(shareId, file.thumb.id), thumbSize, { file: await keyFor(file.thumb.key) })
            : null,
      };
    }),
  );
  return { name: note.name, items, folders: 0 };
}

type Reader = (id: string, entry: FileEntry) => Promise<CipherObject | null>;

async function fileItem(id: string, entry: FileEntry, reader: Reader): Promise<GuestItem> {
  const thumb = typeof entry.thumb === 'string' && entry.thumb ? entry.thumb : null;
  return {
    id,
    name: typeof entry.name === 'string' && entry.name ? entry.name : id,
    type: typeof entry.type === 'string' ? entry.type : '',
    size: typeof entry.size === 'number' ? entry.size : 0,
    mtime: typeof entry.mtime === 'number' ? entry.mtime : null,
    object: await reader(id, entry),
    thumb: thumb ? await reader(thumb, entry) : null,
  };
}

async function wholeFolder(shareId: string, folderKey: Uint8Array, note: Note, listing: Listing): Promise<GuestFolder> {
  if (!listing.manifest) throw new CryptError('the server sent no folder list');
  const manifest = await openManifest(folderKey, note.owner, note.folder, listing.manifest);
  const listed = sizes(listing);
  const items: GuestItem[] = [];
  let folders = 0;
  const reader: Reader = async (id, entry) => {
    const size = listed.get(id);
    const raw = containerKeyOf(manifest, entry, folderKey);
    if (size === undefined || !raw) return null;
    return new CipherObject(cipherFetcher(shareId, id), size, { container: await keyFor(raw) });
  };
  for (const [id, entry] of Object.entries(manifest.entries)) {
    if (entry.kind === 'folder') folders += 1;
    else if (entry.kind === 'file') items.push(await fileItem(id, entry, reader));
  }
  items.sort((a, b) => collator.compare(a.name, b.name));
  return { name: manifest.name || note.name, items, folders };
}

/** The link's files; throws CryptError when the folder list doesn't open with the link's key. */
export function openFolder(shareId: string, key: Uint8Array, note: Note, listing: Listing): Promise<GuestFolder> {
  return note.files ? selectedFiles(shareId, note, listing) : wholeFolder(shareId, key, note, listing);
}
