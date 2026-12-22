// Opening encrypted mail in the reader. Stalwart (with "Encrypt my stored
// mail" on) and other Aird people's browsers store PGP/MIME: the encrypted
// part is downloaded, decrypted here with the person's private keys (sealed
// in their self space), and read as MIME. The reader then shows the body as
// usual; the files inside are kept for the visit (./Extras lists them).
//
// The body comes back as data/bodies' Body: pictures the HTML shows become
// data: URLs, so nothing decrypted is fetched from the server again.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import { t } from '@shell';
import { escapeHtml, htmlToText, textToHtml, type Body } from '../data/bodies';
import type { EmailBodyPart } from '../data/types';
import { PGP_CONTROL } from './format';
import { keysOn, myUser } from './lib';
import { readEntity, type OpenedFile, type OpenedMessage } from './mime';
import { myKeys } from './mykey';
import { decrypt, type OpenedKeys } from './pgp';

export type OpenState =
  | { readonly kind: 'open'; readonly files: readonly OpenedFile[] }
  /** This device has no keys yet (approve it, or unlock). */
  | { readonly kind: 'locked' }
  /** None of the person's keys opens it (sent to another key, or a key from before a reset). */
  | { readonly kind: 'nokey' }
  | { readonly kind: 'failed' };

const KEEP = 20;
/** Pictures bigger than this stay files instead of showing in the body. */
const MAX_INLINE_BYTES = 5 * 1024 * 1024;

const states = signal<ReadonlyMap<string, OpenState>>(new Map());

const keyOf = (account: string, id: string) => `${account}\n${id}`;

/** How an encrypted message opened on this device (null before it was tried). */
export function openState(account: string, id: string): OpenState | null {
  return states.value.get(keyOf(account, id)) ?? null;
}

function remember(account: string, id: string, state: OpenState): void {
  const next = new Map(states.value);
  next.delete(keyOf(account, id));
  next.set(keyOf(account, id), state);
  while (next.size > KEEP) next.delete(next.keys().next().value as string);
  states.value = next;
}

/** Decrypt the encrypted part (`data`, armored or binary) and read the MIME inside. */
export async function decryptEntity(data: Uint8Array, keys: OpenedKeys): Promise<OpenedMessage> {
  return readEntity(await decrypt(data, keys));
}

function base64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/** The reader's Body for an opened message, and the files left to list. */
export function bodyOf(message: OpenedMessage): { body: Body; files: readonly OpenedFile[] } {
  const shown = new Set<OpenedFile>();
  let html = message.html;
  if (html) {
    for (const file of message.files) {
      if (!file.cid || !file.type.startsWith('image/') || file.size > MAX_INLINE_BYTES) continue;
      const ref = new RegExp(`cid:${file.cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi');
      if (!ref.test(html)) continue;
      html = html.replace(ref, `data:${file.type};base64,${base64(file.bytes)}`);
      shown.add(file);
    }
  }
  const text = message.text ?? (html ? htmlToText(html) : '');
  const body: Body = { html: html || textToHtml(text), text, rich: !!message.html, truncated: false, inline: [] };
  return { body, files: message.files.filter((file) => !shown.has(file)) };
}

function noticeBody(kind: Exclude<OpenState['kind'], 'open'>): Body {
  const text = t(`mail.e2ee.body.${kind}`);
  return { html: `<p>🔒 ${escapeHtml(text)}</p>`, text, rich: false, truncated: false, inline: [] };
}

/** The encrypted part of a PGP/MIME message: the one after the control part. */
export function encryptedPart(parts: readonly EmailBodyPart[]): EmailBodyPart | null {
  const others = parts.filter((part) => part.blobId && (part.type ?? '').toLowerCase() !== PGP_CONTROL);
  return others.find((part) => (part.type ?? '').toLowerCase() === 'application/octet-stream') ?? others[0] ?? null;
}

/** Open an encrypted message for the reader (data/bodies calls this for PGP/MIME mail). */
export async function openBody(account: string, id: string, attachments: readonly EmailBodyPart[]): Promise<Body> {
  const lib = await keysOn();
  if (!lib) {
    remember(account, id, { kind: 'locked' });
    return noticeBody('locked');
  }
  const part = encryptedPart(attachments);
  if (!part?.blobId) {
    remember(account, id, { kind: 'failed' });
    return noticeBody('failed');
  }
  const [mine, blob] = await Promise.all([
    myKeys(lib, myUser()),
    getEngine().download(account, part.blobId, part.name ?? 'encrypted.asc', part.type ?? 'application/octet-stream'),
  ]);
  if (!mine.keys.length) {
    remember(account, id, { kind: 'nokey' });
    return noticeBody('nokey');
  }
  let message: OpenedMessage;
  try {
    message = await decryptEntity(new Uint8Array(await blob.arrayBuffer()), mine.keys);
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    const kind = /decryption key|session key/i.test(reason) ? 'nokey' : 'failed';
    remember(account, id, { kind });
    return noticeBody(kind);
  }
  const { body, files } = bodyOf(message);
  remember(account, id, { kind: 'open', files });
  return body;
}
