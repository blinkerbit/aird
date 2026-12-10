// Dragging rows: onto a folder in the sidebar (entity refs), into a text field
// or onto a new tab (their links), and out of the browser as an .eml file
// (one message, in Chrome and Edge, which honour DownloadURL).
import { getEngine } from '@engine';
import { t } from '@shell';
import { whereOf, type Email } from '../data/types';
import { refsFor, splitKey } from '../state/context';
import { routeUrl } from '../state/route';
import { downloadUrl } from '../reader/attachments-data';

/** A message's own address in Aird, opening it full size. */
export function messageLink(account: string, id: string, origin = globalThis.location?.origin ?? ''): string {
  return `${origin}${routeUrl({ account, email: id, reader: 'full' })}`;
}

/** A file name for a message: its subject, made safe, with .eml. */
export function emlName(subject: string | null | undefined): string {
  const clean = (subject ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${clean || t('mail.list.noSubject')}.eml`;
}

/** What a drag of these rows carries. */
export function dragData(keys: readonly string[], origin = globalThis.location?.origin ?? ''): Map<string, string> {
  const data = new Map<string, string>();
  data.set('application/x-aird-entities+json', JSON.stringify({ refs: refsFor(keys) }));
  const links = keys.map((key) => {
    const { account, id } = splitKey(key);
    return messageLink(account, id, origin);
  });
  data.set('text/uri-list', links.join('\r\n'));
  data.set('text/plain', links.join('\n'));
  const only = keys.length === 1 ? keys[0] : undefined;
  if (only) {
    const { account, id } = splitKey(only);
    const email = getEngine().record<Email>(whereOf(account, 'Email'), id).peek();
    // The blob comes with the rows on screen (extras.ts); without it, no file to drag yet.
    if (email?.blobId) {
      const name = emlName(email.subject);
      data.set('DownloadURL', `message/rfc822:${name.replace(/:/g, ' ')}:${origin}${downloadUrl(account, email.blobId, name)}`);
    }
  }
  return data;
}

/** Rows dragged onto a folder (or out of Aird). */
export function dragRows(keys: readonly string[], event: DragEvent): void {
  const transfer = event.dataTransfer;
  if (!transfer) return;
  for (const [type, value] of dragData(keys)) transfer.setData(type, value);
  transfer.effectAllowed = 'copyMove';
}
