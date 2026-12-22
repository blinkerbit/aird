// A folder of Encrypted storage as one zip, made in the browser (the server
// can't read the files): each file is read and decrypted part by part and
// streamed into fflate's zip writer, so only a part is decrypted at a time.
// The zip is put together in memory and saved as a download, so folders over
// ZIP_MAX are refused (and the zip has no zip64 either).
import { Zip, ZipPassThrough } from 'fflate';
import { decryptRange } from '@lib/e2ee/files/decrypt';
import { cipherSizeOf } from '@lib/e2ee/files/format';
import { saveFile, tracker } from '@lib/legacy/transfers';
import { objectUrl, readFolder, type FolderView } from './data';
import { cipherFetcher, keyOf } from './ops';
import type { FileEntry } from './model';

/** Plaintext read per step. */
const PART = 1024 * 1024;
/** Folder depth followed at most. */
const MAX_DEPTH = 32;
/** Plaintext a zip holds at most (kept in memory; no zip64 past 4 GB). */
export const ZIP_MAX = 2 * 1024 * 1024 * 1024;

export interface ZipItem {
  readonly view: FolderView;
  readonly id: string;
  readonly entry: FileEntry;
  /** Its path inside the zip. */
  readonly path: string;
}

/** Every file under a folder, with its path in the zip. */
export async function collectFiles(view: FolderView, prefix = '', depth = 0): Promise<ZipItem[]> {
  const out: ZipItem[] = [];
  for (const [id, entry] of Object.entries(view.manifest.entries)) {
    const path = `${prefix}${entry.name.replace(/[\\/]/g, '_')}`;
    if (entry.kind === 'file') out.push({ view, id, entry, path });
    else if (depth < MAX_DEPTH) {
      const child = await readFolder(view.owner, id, { fresh: true });
      out.push(...(await collectFiles(child, `${path}/`, depth + 1)));
    }
  }
  return out;
}

export interface ZipSink {
  write(chunk: Uint8Array): Promise<void> | void;
  close(): Promise<Blob | null> | Blob | null;
}

/** Collects the zip in memory. */
export function memorySink(): ZipSink {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  return {
    write: (chunk) => {
      chunks.push(chunk as Uint8Array<ArrayBuffer>);
    },
    close: () => new Blob(chunks, { type: 'application/zip' }),
  };
}

/** `path`, or `path (2).ext`… so no two files in the zip share a path (case aside). */
function uniquePath(used: Set<string>, path: string): string {
  let next = path;
  let n = 2;
  while (used.has(next.toLowerCase())) {
    next = path.replace(/(\.[^./]*)?$/, ` (${n})$1`);
    n += 1;
  }
  used.add(next.toLowerCase());
  return next;
}

function stopIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
}

/**
 * Write `items` as a zip into `sink`, decrypting each part as it goes.
 * `onProgress` gets plaintext bytes done and the total.
 */
export async function writeZip(items: readonly ZipItem[], sink: ZipSink, onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<Blob | null> {
  const total = items.reduce((sum, item) => sum + item.entry.size, 0);
  let done = 0;
  let failure: Error | null = null;
  let writing: Promise<void> = Promise.resolve();
  const zip = new Zip((error, chunk) => {
    if (error) {
      failure = error;
      return;
    }
    writing = writing.then(() => sink.write(chunk));
  });
  const flushed = async () => {
    await writing;
    if (failure) throw failure;
  };
  const used = new Set<string>();
  for (const item of items) {
    stopIfAborted(signal);
    const file = new ZipPassThrough(uniquePath(used, item.path));
    file.mtime = item.entry.mtime || Date.now();
    zip.add(file);
    const key = await keyOf(item.view, item.entry);
    const fetchCipher = cipherFetcher(objectUrl(item.view.owner, item.view.folder, item.id));
    const size = cipherSizeOf(item.entry.size);
    if (item.entry.size === 0) file.push(new Uint8Array(0), true);
    for (let at = 0; at < item.entry.size; at += PART) {
      stopIfAborted(signal);
      const part = await decryptRange(fetchCipher, size, key, at, Math.min(item.entry.size, at + PART) - 1);
      file.push(part, at + PART >= item.entry.size);
      done += part.length;
      onProgress?.(done, total);
      await flushed();
    }
  }
  zip.end();
  await flushed();
  return sink.close();
}

/** Download a folder as a zip, with its progress in the transfers panel. */
export async function downloadFolderZip(view: FolderView, name: string): Promise<'done' | 'failed' | 'cancelled' | 'too_big'> {
  const controller = new AbortController();
  const zipName = `${name || 'Encrypted storage'}.zip`;
  const id = tracker.addTransfer(zipName, 0, 'download', { status: 'preparing', onCancel: () => controller.abort() });
  try {
    const items = await collectFiles(view);
    const total = items.reduce((sum, item) => sum + item.entry.size, 0);
    if (total > ZIP_MAX) {
      tracker.failTransfer(id, 'too_big');
      return 'too_big';
    }
    tracker.updateProgress(id, 0, total);
    tracker.setTransferStatus(id, 'active', '');
    const blob = await writeZip(items, memorySink(), (done) => tracker.updateProgress(id, done, total), controller.signal);
    if (blob) await saveFile(blob, zipName);
    tracker.completeTransfer(id);
    return 'done';
  } catch (error) {
    if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      tracker.cancelTransfer(id);
      return 'cancelled';
    }
    tracker.failTransfer(id, error instanceof Error ? error.message : '');
    return 'failed';
  }
}
