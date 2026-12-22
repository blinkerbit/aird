// Where the rest of Mail meets "Encrypt my stored mail". Tiny on purpose:
// the list, reader, bodies and composer import it on first load, and every
// call here does nothing (and loads nothing) while the e2ee flag is off.
import type { Upload } from '../compose/prepare';
import type { Body } from '../data/bodies';
import type { EmailBodyPart } from '../data/types';
import { isPgpMime } from './format';
import { e2eeFlag } from './lib';
import { mailSwitch } from './status';

export { isPgpMime } from './format';

/** An encrypted (PGP/MIME) message, and the e2ee flag is on. */
export function isEncryptedMail(email: { readonly attachments?: readonly EmailBodyPart[] | null }): boolean {
  return isPgpMime(email.attachments) && e2eeFlag();
}

/** The reader's body for an encrypted message (decrypted on this device), or null to read it as usual. */
export async function encryptedBody(account: string, id: string, attachments: readonly EmailBodyPart[]): Promise<Body | null> {
  if (!isPgpMime(attachments) || !e2eeFlag()) return null;
  const { openBody } = await import('./open');
  return openBody(account, id, attachments);
}

/** An encrypted message's files for the composer (uploaded again from this device), or null to use its parts. */
export async function encryptedFiles(account: string, email: { readonly id: string; readonly attachments?: readonly EmailBodyPart[] | null }): Promise<Upload[] | null> {
  if (!isEncryptedMail(email)) return null;
  const { decryptedUploads } = await import('./reattach');
  return decryptedUploads(account, email.id);
}

export interface SendRecipients {
  readonly to: readonly { readonly email: string }[];
  readonly cc: readonly { readonly email: string }[];
  readonly bcc: readonly { readonly email: string }[];
  /** The Drafts folder the encrypted copy is saved in. */
  readonly drafts: string;
}

/**
 * The draft id to send: `emailId` itself, or an encrypted copy of it when the
 * sender and everyone it goes to have "Encrypt my stored mail" on. Rejects
 * when it should have been encrypted and couldn't be (it is then not sent).
 */
export async function sealForSend(account: string, emailId: string, recipients: SendRecipients): Promise<string> {
  if (!e2eeFlag()) return emailId;
  const { encryptDraft } = await import('./send');
  return encryptDraft(account, emailId, recipients);
}

export interface SentResult {
  /** The id sent is the encrypted copy sealForSend made (Aird to Aird). */
  readonly encrypted: boolean;
  /** Sent at a later time rather than now. */
  readonly scheduled: boolean;
  /** How long Undo is offered, in ms. */
  readonly undoMs: number;
  /** Settles once the server has the submission. */
  readonly done: Promise<unknown>;
}

/**
 * After a send with "Encrypt my stored mail" on: its readable Sent copy is
 * encrypted once Undo is over (./aftersend). Does nothing (and loads
 * nothing) with the flag or the switch off.
 */
export function encryptSentCopy(account: string, emailId: string, sent: SentResult): void {
  if (sent.encrypted || !e2eeFlag() || mailSwitch().value !== 'on') return;
  import('./aftersend')
    .then((module) => module.encryptSentCopy(account, emailId, sent))
    .catch(() => undefined);
}

/**
 * A saved draft's HTML with the titles of its end-to-end chips opened on this
 * device again (they are saved without: ./draftchips). As it is with the flag
 * off, or when no chip lacks a title.
 */
export async function openedChipTitles(html: string): Promise<string> {
  if (!e2eeFlag() || !html.includes('data-title=""')) return html;
  const { openChipTitles } = await import('./chiptitles');
  return openChipTitles(html).catch(() => html);
}
