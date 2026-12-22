// Continuing, editing or forwarding an encrypted message (an encrypted send
// undone, a scheduled one cancelled): the files inside it, opened on this
// device by the reader's body load (./open), are uploaded again so the
// composer can attach them. The encrypted parts themselves are never attached.
import { getEngine } from '@engine';
import type { Upload } from '../compose/prepare';
import { openState } from './open';

export async function decryptedUploads(account: string, emailId: string): Promise<Upload[]> {
  const state = openState(account, emailId);
  if (state?.kind !== 'open') return [];
  const engine = getEngine();
  const out: Upload[] = [];
  for (const file of state.files) {
    const uploaded = await engine.upload(account, new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.type }));
    out.push({
      key: uploaded.blobId,
      name: file.name || 'attachment',
      type: file.type,
      size: file.size,
      blobId: uploaded.blobId,
      progress: 1,
      error: null,
      ...(file.cid && file.inline ? { cid: file.cid } : {}),
    });
  }
  return out;
}
