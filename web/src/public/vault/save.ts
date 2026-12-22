// Saving a decrypted file. Where the browser lets the page write a file the
// guest picks (showSaveFilePicker), big files go straight to disk part by
// part; otherwise the plaintext is gathered in memory and saved as a download.
import type { CipherObject } from './crypt';

/** From this size, write to disk as it decrypts when the browser can. */
const STREAM_FROM_BYTES = 64 * 1024 * 1024;

interface Writable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
type Picker = (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<Writable> }>;

/** The plaintext of a whole object, as one Blob of `type`. */
export async function readBlob(object: CipherObject, type: string, onProgress?: (done: number, total: number) => void, limit?: number): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  await object.readAll(
    (part, done, total) => {
      parts.push(part as Uint8Array<ArrayBuffer>);
      onProgress?.(done, total);
    },
    limit === undefined ? {} : { limit },
  );
  return new Blob(parts, { type });
}

/** Hand a Blob to the browser's downloads. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  // The download has its own copy once it started.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Decrypt and save one file. Resolves false when the guest closed the save
 * dialog; rejects when the file didn't decrypt.
 */
export async function saveObject(object: CipherObject, name: string, onProgress?: (done: number, total: number) => void): Promise<boolean> {
  const picker = (globalThis as { showSaveFilePicker?: Picker }).showSaveFilePicker;
  if (picker && (await object.plainSize()) >= STREAM_FROM_BYTES) {
    let file: Writable;
    try {
      file = await (await picker({ suggestedName: name })).createWritable();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return false;
      throw error;
    }
    try {
      await object.readAll(async (part, done, total) => {
        await file.write(part);
        onProgress?.(done, total);
      });
      await file.close();
      return true;
    } catch (error) {
      await file.abort().catch(() => undefined);
      throw error;
    }
  }
  // Octet-stream: saved as is, never opened by the browser as this site.
  saveBlob(await readBlob(object, 'application/octet-stream', onProgress), name);
  return true;
}
