// The checks before a message goes: what stops it outright (nobody to send
// to, attachments not ready, nothing to send from), then the questions that
// can be answered "send anyway": no subject, nothing written, an attachment
// mentioned but missing, leftover placeholders, replying from another
// address than the one written to, people outside, and "send this?".
import type { MessageKey } from '@contracts/ui';
import { confirmDialog } from '@kit/dialog';
import { getSetting, t } from '@shell';
import type { MailAccount } from '../data/accounts';
import type { Identity } from '../data/types';
import { externalRecipients, leftovers, mentionsAttachment, type Recipient } from './model';
import type { Upload } from './prepare';

export type Problem = { readonly key: MessageKey; readonly tone: 'warning' | 'error' };

/** What stops sending before anything is asked: nobody to send to, or attachments not ready. */
export function sendBlocker(recipients: number, uploads: readonly Upload[]): Problem | null {
  if (!recipients) return { key: 'mail.compose.noRecipients', tone: 'error' };
  if (uploads.some((item) => !item.blobId && !item.error)) return { key: 'mail.compose.waitUploads', tone: 'warning' };
  if (uploads.some((item) => item.error)) return { key: 'mail.compose.failedUploads', tone: 'error' };
  return null;
}

/** Nothing to send from: no identity, or an account that can't send. */
export function cannotSend(account: MailAccount | undefined, identity: Identity | null): MessageKey | null {
  if (!identity) return 'mail.compose.noIdentity';
  return account?.canSubmit ? null : 'mail.compose.cannotSend';
}

export interface Question {
  readonly needed: boolean;
  readonly title: MessageKey;
  readonly body: string;
  readonly confirm: MessageKey;
}

/** Ask each question that applies, in order; false as soon as one is declined. */
export async function confirmAll(questions: readonly Question[]): Promise<boolean> {
  for (const question of questions) {
    if (question.needed && !(await confirmDialog({ title: t(question.title), body: question.body, confirmLabel: t(question.confirm) }))) return false;
  }
  return true;
}

export interface CheckInput {
  readonly recipients: readonly Recipient[];
  readonly subject: string;
  /** What was written (no signature, quote or footer). */
  readonly body: string;
  readonly uploads: readonly Upload[];
  /** The message forwards or quotes something, so an empty body can be fine. */
  readonly carries: boolean;
  readonly ownDomains: ReadonlySet<string>;
  /** Replying: the address the message was written to, when it isn't the one sending. */
  readonly wrongFrom: { readonly from: string; readonly to: string } | null;
}

/** The questions before sending, in the order they're asked. */
export function sendQuestions(input: CheckInput): Question[] {
  const outside = externalRecipients(input.recipients, input.ownDomains);
  const left = leftovers(`${input.subject}\n${input.body}`);
  const empty = !input.body.trim() && !input.uploads.length && !input.carries;
  return [
    { needed: !input.subject.trim(), title: 'mail.compose.noSubjectTitle', body: t('mail.compose.noSubject'), confirm: 'mail.compose.sendAnyway' },
    { needed: empty, title: 'mail.compose.emptyTitle', body: t('mail.compose.empty'), confirm: 'mail.compose.sendAnyway' },
    { needed: getSetting<boolean>('mail.check_attachments') === true && !input.uploads.length && mentionsAttachment(`${input.subject}\n${input.body}`), title: 'mail.compose.forgotTitle', body: t('mail.compose.forgot'), confirm: 'mail.compose.sendAnyway' },
    { needed: left.length > 0, title: 'mail.compose.leftoverTitle', body: t('mail.compose.leftover', { list: left.join(', ') }), confirm: 'mail.compose.sendAnyway' },
    { needed: input.wrongFrom !== null, title: 'mail.compose.wrongFromTitle', body: t('mail.compose.wrongFrom', { from: input.wrongFrom?.from ?? '', to: input.wrongFrom?.to ?? '' }), confirm: 'mail.compose.sendAnyway' },
    { needed: getSetting<boolean>('mail.confirm_external') === true && outside.length > 0 && input.ownDomains.size > 0, title: 'mail.compose.externalTitle', body: t('mail.compose.externalBody', { list: outside.map((item) => item.email).join(', ') }), confirm: 'mail.compose.send' },
    { needed: getSetting<boolean>('mail.confirm_send') === true, title: 'mail.compose.confirmTitle', body: t('mail.compose.confirmBody', { count: input.recipients.length }), confirm: 'mail.compose.send' },
  ];
}
