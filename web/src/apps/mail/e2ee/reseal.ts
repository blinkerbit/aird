// Encrypting one stored message in the browser: download it, encrypt it to
// the person's key as PGP/MIME, import it with the same folders, flags and
// date, and delete the readable copy. "Also encrypt existing mail" uses it
// (./migrate), and so do Sent copies once a send can't be undone (./aftersend).
// The message gets a new id, so a pending follow-up reminder is moved to it.
import type { Timer } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { mailAccounts } from '../data/accounts';
import { KEYWORD, type EmailBodyPart } from '../data/types';
import { isPgpMime } from './format';
import { encryptMessage } from './mime';
import { encryptTo } from './pgp';

const MAX_BYTES = 35 * 1024 * 1024;
const SNOOZED = '$snoozed';
const FOLLOW_UP = 'mail.follow_up';

/** What Email/get must return for skip() and encryptOne(). */
export const LISTED_PROPS = ['id', 'blobId', 'size', 'receivedAt', 'mailboxIds', 'keywords', 'attachments'] as const;

export interface Listed {
  readonly id: string;
  readonly blobId?: string;
  readonly size?: number;
  readonly receivedAt?: string;
  readonly mailboxIds?: Readonly<Record<string, boolean>>;
  readonly keywords?: Readonly<Record<string, boolean>>;
  readonly attachments?: readonly EmailBodyPart[];
}

/** Sent copies this tab will encrypt itself once Undo is over (./aftersend); the migration leaves them alone. */
export const waitingSent = new Set<string>();

/** The person's own primary mailbox (shared mailboxes are never encrypted). */
export function ownAccount(account: string): boolean {
  const found = mailAccounts(getEngine().session.value).find((item) => item.id === account);
  return !!found && found.isPersonal && found.isPrimary;
}

/** Whether a message is left as it is: already encrypted, a draft, snoozed (its timer knows the id), or huge. */
export function skip(email: Listed): boolean {
  const keywords = email.keywords ?? {};
  return isPgpMime(email.attachments) || !!keywords[KEYWORD.draft] || !!keywords[SNOOZED] || !email.blobId || (email.size ?? 0) > MAX_BYTES;
}

/** One message as skip() and encryptOne() need it, or null when it's gone. */
export async function listed(account: string, id: string): Promise<Listed | null> {
  const [got] = await getEngine().jmap([['Email/get', { accountId: account, ids: [id], properties: [...LISTED_PROPS], bodyProperties: ['type'] }]]);
  return ((got?.list ?? []) as readonly Listed[])[0] ?? null;
}

/** Encrypt one message in place; its new id, or null when the server wouldn't take the copy. */
export async function encryptOne(account: string, email: Listed, publicKey: string): Promise<string | null> {
  const engine = getEngine();
  const blob = await engine.download(account, email.blobId ?? '', 'message.eml', 'message/rfc822');
  const sealed = await encryptMessage(new Uint8Array(await blob.arrayBuffer()), (inner) => encryptTo(inner, [publicKey]));
  const uploaded = await engine.upload(account, new Blob([sealed as Uint8Array<ArrayBuffer>], { type: 'message/rfc822' }));
  const [imported] = await engine.jmap([
    ['Email/import', { accountId: account, emails: { m: { blobId: uploaded.blobId, mailboxIds: email.mailboxIds ?? {}, keywords: email.keywords ?? {}, ...(email.receivedAt ? { receivedAt: email.receivedAt } : {}) } } }],
  ]);
  const id = (imported?.created as Record<string, { id?: string }> | undefined)?.m?.id;
  if (!id) return null;
  await engine.jmap([['Email/set', { accountId: account, destroy: [email.id] }]]);
  return id;
}

/** Pending follow-up reminders in `account`, by message id (none when they can't be read). */
export async function followUps(account: string): Promise<Map<string, Timer>> {
  const out = new Map<string, Timer>();
  try {
    const answer = await getEngine().http.get<{ items?: readonly Timer[] }>('/api/timers', { query: { kind: FOLLOW_UP } });
    for (const timer of answer.items ?? []) {
      const id = timer.payload['emailId'];
      if (timer.state === 'pending' && timer.payload['accountId'] === account && typeof id === 'string') out.set(id, timer);
    }
  } catch {
    // Without the list a reminder may end with its message; the mail is still encrypted.
  }
  return out;
}

async function moveFollowUp(account: string, timer: Timer, id: string): Promise<void> {
  const engine = getEngine();
  await engine.http.post<Timer>('/api/timers', { kind: FOLLOW_UP, dueAt: timer.dueAt, key: `${FOLLOW_UP}:${account}:${id}`, payload: { ...timer.payload, emailId: id } });
  await engine.http.del(`/api/timers/${encodeURIComponent(timer.id)}`).catch(() => undefined);
}

/** encryptOne(), and its follow-up reminder (if any) moves to the new id. False when nothing changed. */
export async function reseal(account: string, email: Listed, publicKey: string, reminders: ReadonlyMap<string, Timer>): Promise<boolean> {
  const id = await encryptOne(account, email, publicKey);
  if (!id) return false;
  const reminder = reminders.get(email.id);
  if (reminder) await moveFollowUp(account, reminder, id).catch(() => undefined);
  return true;
}
