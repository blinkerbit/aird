// Redirect (resend): the message goes on unchanged, still from its original
// sender, to new recipients. Resent-From, Resent-To, Resent-Date and
// Resent-Message-ID on top (RFC 5322 §3.6.6) say who passed it on. The raw
// message gets those lines, is uploaded and imported as a copy, the copy is
// submitted to the new recipients only (the envelope), and then removed: the
// original stays as it was.
import { getEngine } from '@engine';
import { MAX_SERVER_HOLD_S } from '../data/accounts';
import { KEYWORD, whereOf } from '../data/types';
import { uniqueAddresses, type Recipient } from './model';

export interface RedirectRequest {
  readonly account: string;
  readonly identityId: string;
  /** The raw message (the original's blobId). */
  readonly blobId: string;
  readonly from: Recipient;
  readonly to: readonly Recipient[];
  readonly cc: readonly Recipient[];
  readonly bcc: readonly Recipient[];
  /** Where the copy waits while it's sent (Drafts). */
  readonly drafts: string;
  readonly undoSeconds: number;
  readonly serverHold: number;
  readonly label: string;
}

/** A header word: as it is in plain ASCII, else RFC 2047 UTF-8. */
function headerWord(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return /[",;:<>@()[\]\\]/.test(text) ? `"${text.replace(/["\\]/g, '\\$&')}"` : text;
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `=?UTF-8?B?${btoa(binary)}?=`;
}

const mailbox = (person: Recipient): string => (person.name ? `${headerWord(person.name)} <${person.email}>` : person.email);

const pad = (value: number): string => String(value).padStart(2, '0');

/** "Thu, 10 Dec 2026 14:05:00 +0530" (RFC 5322 date-time, in local time). */
export function rfc5322Date(at: Date): string {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const offset = -at.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const zone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
  return `${days[at.getDay()] ?? ''}, ${at.getDate()} ${months[at.getMonth()] ?? ''} ${at.getFullYear()} ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())} ${zone}`;
}

/** The Resent-* block put on top of the message. */
export function resentHeaders(from: Recipient, to: readonly Recipient[], cc: readonly Recipient[], at = new Date(), id: string = crypto.randomUUID()): string {
  const domain = from.email.split('@')[1] ?? 'aird.invalid';
  const lines = [
    `Resent-Date: ${rfc5322Date(at)}`,
    `Resent-From: ${mailbox(from)}`,
    ...(to.length ? [`Resent-To: ${to.map(mailbox).join(', ')}`] : []),
    ...(cc.length ? [`Resent-Cc: ${cc.map(mailbox).join(', ')}`] : []),
    `Resent-Message-ID: <${id}@${domain}>`,
  ];
  return `${lines.join('\r\n')}\r\n`;
}

/** Redirect a message; `done` settles when the server took it, and undo cancels it while it's held. */
export async function redirect(request: RedirectRequest): Promise<{ readonly done: Promise<unknown>; readonly undo: () => Promise<void> }> {
  const engine = getEngine();
  const raw = await engine.download(request.account, request.blobId, 'message.eml', 'message/rfc822');
  const copy = new Blob([resentHeaders(request.from, request.to, request.cc), raw], { type: 'message/rfc822' });
  const uploaded = await engine.upload(request.account, copy);
  const [result] = await engine.jmap([
    ['Email/import', { accountId: request.account, emails: { copy: { blobId: uploaded.blobId, mailboxIds: { [request.drafts]: true }, keywords: { [KEYWORD.draft]: true, [KEYWORD.seen]: true } } } }],
  ]);
  const emailId = (result?.created as Readonly<Record<string, { readonly id?: string }>> | undefined)?.copy?.id;
  if (!emailId) throw new Error(String((result?.notCreated as Readonly<Record<string, { readonly type?: string }>> | undefined)?.copy?.type ?? 'import'));
  const hold = Math.min(request.serverHold, MAX_SERVER_HOLD_S);
  const serverHold = request.undoSeconds > 0 && hold > 0;
  const recipients = uniqueAddresses([...request.to, ...request.cc, ...request.bcc]);
  const handle = engine.change({
    ...whereOf(request.account, 'EmailSubmission'),
    create: {
      send: {
        identityId: request.identityId,
        emailId,
        envelope: { mailFrom: { email: request.from.email, parameters: serverHold ? { HOLDFOR: String(request.undoSeconds) } : null }, rcptTo: recipients.map((email) => ({ email, parameters: null })) },
      },
    },
    args: { onSuccessDestroyEmail: ['#send'] },
    label: request.label,
    ...(request.undoSeconds > 0 && !serverHold ? { holdMs: request.undoSeconds * 1000 } : {}),
  });
  let submitted: string | null = null;
  const done = handle.done.then((outcome) => {
    submitted = outcome.created.send ?? null;
    return outcome;
  });
  done.catch(() => undefined);
  return {
    done,
    undo: async () => {
      if (!submitted) {
        await handle.undo();
        if (!submitted) {
          engine.change({ ...whereOf(request.account, 'Email'), destroy: [emailId], label: request.label });
          return;
        }
      }
      await engine.change({ ...whereOf(request.account, 'EmailSubmission'), update: { [submitted]: { undoStatus: 'canceled' } }, label: request.label }).done;
    },
  };
}
