// Sending without a connection. The message is saved as a draft (the engine
// keeps that save, across a reload too, and makes it once it's back online)
// and the send waits here, by its Message-ID. Back online, each waiting
// message is found by that Message-ID and sent; the list survives a reload.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import { toast } from '@kit/toast';
import { readStored, writeStored } from '@lib/storage';
import { t } from '@shell';
import type { Draft, Recipient } from './model';
import { sendDraft, type Boxes } from './send';

export interface PendingSend {
  readonly key: string;
  readonly account: string;
  readonly identityId: string;
  /** The draft's Message-ID (without < >). */
  readonly messageId: string;
  readonly boxes: Boxes;
  readonly label: string;
  readonly subject: string;
  readonly from: Recipient;
  readonly to: readonly Recipient[];
  readonly cc: readonly Recipient[];
  readonly bcc: readonly Recipient[];
  readonly sendAt: number | null;
  readonly serverHold: number;
  readonly envelopeFrom?: string;
  readonly dsn?: boolean;
  readonly requireTls?: boolean;
  readonly file?: Readonly<Record<string, unknown>>;
  /** Times it was looked for and not found (the draft's save still on its way). */
  readonly misses: number;
}

const STORED = 'mail.pendingSends';
/** Looked for this many times after the connection came back: the save must have failed. */
const MAX_MISSES = 6;

function stored(): readonly PendingSend[] {
  try {
    const list = readStored<unknown>(STORED);
    return Array.isArray(list) ? (list as PendingSend[]).filter((item) => typeof item?.key === 'string' && typeof item.messageId === 'string') : [];
  } catch {
    return [];
  }
}

/** Messages waiting for the connection, oldest first. */
export const pendingSends = signal<readonly PendingSend[]>(stored());

function keep(list: readonly PendingSend[]): void {
  pendingSends.value = list;
  writeStored(STORED, list);
}

export function queueSend(item: PendingSend): void {
  keep([...pendingSends.value.filter((old) => old.key !== item.key), item]);
}

const drop = (key: string) => keep(pendingSends.value.filter((item) => item.key !== key));

/** A Message-ID for a draft sent offline: unique, on the sender's domain. */
export function newMessageId(from: string): string {
  return `${crypto.randomUUID()}@${from.split('@')[1] || 'aird.invalid'}`;
}

/** The saved draft with this Message-ID (among the newest in Drafts), once the save has reached the server. */
async function findDraft(account: string, drafts: string, messageId: string): Promise<string | null> {
  const [, got] = await getEngine().jmap([
    ['Email/query', { accountId: account, filter: { inMailbox: drafts }, sort: [{ property: 'receivedAt', isAscending: false }], limit: 50 }],
    ['Email/get', { accountId: account, '#ids': { resultOf: 0, path: '/ids' }, properties: ['messageId'] }],
  ]);
  const list = (got?.list ?? []) as readonly { readonly id: string; readonly messageId?: readonly string[] | null }[];
  return list.find((email) => email.messageId?.includes(messageId))?.id ?? null;
}

const envelopeDraft = (item: PendingSend): Draft => ({
  from: item.from,
  sender: null,
  to: item.to,
  cc: item.cc,
  bcc: item.bcc,
  replyTo: [],
  subject: item.subject,
  html: null,
  text: '',
  attachments: [],
  inReplyTo: [],
  references: [],
  receipt: false,
  priority: 'normal',
});

let running = false;

/** Send what's waiting (when online). Each message goes once; a save that never arrives is given up on, with a note. */
export async function flushPending(): Promise<void> {
  const engine = getEngine();
  if (running || !engine.status.value.online || !pendingSends.value.length) return;
  running = true;
  try {
    for (const item of pendingSends.value) {
      const emailId = await findDraft(item.account, item.boxes.drafts, item.messageId).catch(() => null);
      if (!emailId) {
        const misses = item.misses + 1;
        if (misses >= MAX_MISSES && !engine.status.value.pending) {
          drop(item.key);
          toast({ message: t('mail.outbox.lost', { subject: item.subject || t('mail.list.noSubject') }), tone: 'error' });
        } else keep(pendingSends.value.map((old) => (old.key === item.key ? { ...old, misses } : old)));
        continue;
      }
      drop(item.key);
      try {
        const sent = await sendDraft({ account: item.account, identityId: item.identityId, emailId, draft: envelopeDraft(item), boxes: item.boxes, undoSeconds: 0, serverHold: item.serverHold, sendAt: item.sendAt, label: item.label, ...(item.envelopeFrom ? { envelopeFrom: item.envelopeFrom } : {}), dsn: item.dsn, requireTls: item.requireTls, file: item.file });
        await sent.done;
        toast({ message: t('mail.outbox.sent', { subject: item.subject || t('mail.list.noSubject') }), tone: 'success' });
      } catch {
        toast({ message: t('mail.outbox.failed', { subject: item.subject || t('mail.list.noSubject') }), tone: 'error' });
      }
    }
  } finally {
    running = false;
  }
}
