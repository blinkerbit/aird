// Attachments: their download links (the server always sends them as
// downloads), saving into Files, and "download all" as one zip built on the
// page. Icons and sizes come from @lib/files.
import { getEngine } from '@engine';
import type { MailFileSaved } from '@contracts/wire.generated';
import type { EmailBodyPart } from '../data/types';

export function downloadUrl(account: string, blobId: string, name: string): string {
  return `/api/mail/download/${encodeURIComponent(account)}/${encodeURIComponent(blobId)}/${encodeURIComponent(name || 'attachment')}`;
}

/** An image the body most likely shows itself: inline, with a Content-ID. */
export function likelyInline(part: EmailBodyPart): boolean {
  return !!part.cid && (part.type ?? '').toLowerCase().startsWith('image/') && (part.disposition ?? 'inline') === 'inline';
}

/**
 * Attachments people should see: real files, not images the body already
 * shows. `shown` holds the blob ids the body showed; null while the body is
 * still loading, when inline images with a Content-ID are left out.
 */
export function visibleAttachments(parts: readonly EmailBodyPart[] | undefined, shown: ReadonlySet<string> | null): EmailBodyPart[] {
  return (parts ?? []).filter((part) => {
    if (!part.blobId) return false;
    return shown ? !shown.has(part.blobId) : !likelyInline(part);
  });
}

/** The message an attachment came from: the saved file gets the "Email attachment" tag, naming it. */
export interface SavedFrom {
  readonly emailId: string;
  readonly subject: string;
}

/** Save an attachment into Files: in "Mail attachments", or the folder given ('' is the top); under its own name or the one given. */
export async function saveToFiles(account: string, part: EmailBodyPart, folder?: string, name?: string, from?: SavedFrom | null): Promise<MailFileSaved> {
  return getEngine().http.post<MailFileSaved>('/api/mail/files/save', {
    accountId: account,
    blobId: part.blobId,
    name: name || part.name || 'attachment',
    ...(folder === undefined ? {} : { folder }),
    ...(from?.emailId ? { emailId: from.emailId, subject: from.subject } : {}),
  });
}

/** Click a link the browser treats as a download. */
export function startDownload(url: string, name: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
}

/** A file name not in the zip yet, ignoring case: a number goes before the extension until it is free. */
function unusedName(name: string, used: ReadonlySet<string>): string {
  let unused = name;
  let copy = 1;
  // Each try numbers the original name: "a (2).pdf", not "a (1) (2).pdf".
  while (used.has(unused.toLowerCase())) {
    unused = name.replace(/(\.[^.]*)?$/, ` (${copy})$1`);
    copy += 1;
  }
  return unused;
}

/** Every attachment of a message in one zip. */
export async function downloadAll(account: string, parts: readonly EmailBodyPart[], zipName: string, onProgress?: (done: number, total: number) => void, names?: ReadonlyMap<string, string>): Promise<void> {
  const { zip } = await import('fflate');
  const files: Record<string, Uint8Array> = {};
  const used = new Set<string>();
  let done = 0;
  for (const part of parts) {
    if (!part.blobId) continue;
    const blob = await getEngine().download(account, part.blobId, part.name ?? 'attachment', part.type ?? 'application/octet-stream');
    const name = unusedName((names?.get(part.blobId) || part.name || 'attachment').replace(/[\\/]/g, '_'), used);
    used.add(name.toLowerCase());
    files[name] = new Uint8Array(await blob.arrayBuffer());
    done += 1;
    onProgress?.(done, parts.length);
  }
  const data = await new Promise<Uint8Array>((resolve, reject) => zip(files, { level: 0 }, (error, out) => (error ? reject(error) : resolve(out))));
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type: 'application/zip' }));
  startDownload(url, zipName);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
