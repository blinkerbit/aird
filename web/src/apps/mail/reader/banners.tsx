// The reader's banners and safety notes, in plain words: unsubscribe (the
// link checked first; a mailto sent from the person's account once they say
// so), read receipts, phishing (links off), a scheduled send, being offline,
// and "first time this sender has written to you".
import { useEffect, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import type { MailUnsubscribe } from '@contracts/wire.generated';
import { t } from '@shell';
import type { MailboxSet } from '../data/mailboxes';
import { applyUpdates, markJunk } from '../data/mutate';
import { identitiesByAccount } from '../data/identities';
import { has, KEYWORD, type Email, type Identity } from '../data/types';
import { formatInstant } from '@lib/time';
import { addressLabel } from '../list/MailRow';
import { parseMailto } from '../compose/model';
import { cancelScheduled } from '../compose/send';
import { checkAndOpen } from './MessageBody';
import { deliveredTo, receiptTo } from './headers';

// ── Unsubscribe ──────────────────────────────────────────────────────────

/** The identity a list mail was sent to (so the unsubscribe comes from that address), else the first. */
function identityFor(account: string, email: Email): Identity | null {
  const list = identitiesByAccount.value.get(account) ?? [];
  const to = new Set([...(email.to ?? []), ...(email.cc ?? [])].map((address) => address.email.toLowerCase()).concat(deliveredTo(email).map((address) => address.toLowerCase())));
  return list.find((identity) => identity.email && to.has(identity.email.toLowerCase())) ?? list[0] ?? null;
}

/** Send the list's unsubscribe mail from the person's own account, after they confirm. */
export async function sendUnsubscribe(account: string, email: Email, mailto: string, set: MailboxSet | undefined): Promise<boolean> {
  const fields = parseMailto(mailto);
  const to = fields.to[0]?.email;
  const identity = identityFor(account, email);
  const drafts = set?.byRole.get('drafts')?.id;
  if (!to || !identity?.email || !drafts) throw new Error(t('mail.unsubscribe.error'));
  const ok = await confirmDialog({ title: t('mail.unsubscribe.mailtoTitle'), body: t('mail.unsubscribe.mailtoBody', { to, from: identity.email }), confirmLabel: t('mail.unsubscribe.send') });
  if (!ok) return false;
  const sent = set?.byRole.get('sent')?.id;
  const subject = fields.subject.trim() || 'unsubscribe';
  const [made, submitted] = await getEngine().jmap([
    [
      'Email/set',
      {
        accountId: account,
        create: {
          u: {
            mailboxIds: { [drafts]: true },
            keywords: { [KEYWORD.draft]: true, [KEYWORD.seen]: true },
            from: [{ email: identity.email, ...(identity.name ? { name: identity.name } : {}) }],
            to: [{ email: to }],
            subject,
            bodyValues: { b: { value: fields.body.trim() || 'unsubscribe' } },
            textBody: [{ partId: 'b', type: 'text/plain' }],
          },
        },
      },
    ],
    [
      'EmailSubmission/set',
      {
        accountId: account,
        create: { s: { identityId: identity.id, emailId: '#u' } },
        onSuccessUpdateEmail: { '#s': { [`mailboxIds/${drafts}`]: null, [`keywords/${KEYWORD.draft}`]: null, ...(sent ? { [`mailboxIds/${sent}`]: true } : {}) } },
      },
    ],
  ]);
  const why = (made?.notCreated as Readonly<Record<string, { description?: string }>> | undefined)?.u ?? (submitted?.notCreated as Readonly<Record<string, { description?: string }>> | undefined)?.s;
  if (why) throw new Error(why.description || t('mail.unsubscribe.error'));
  return true;
}

/** Unsubscribe: in one click when the list allows it, else by mail or on the list's page (checked before it opens). */
export async function unsubscribe(account: string, email: Email, set: MailboxSet | undefined): Promise<void> {
  const answer = await getEngine().http.post<MailUnsubscribe>('/api/mail/unsubscribe', { accountId: account, emailId: email.id });
  if (answer.done) {
    toast({ message: t('mail.unsubscribe.done'), tone: 'success' });
    return;
  }
  if (answer.mailto) {
    if (await sendUnsubscribe(account, email, answer.mailto, set)) toast({ message: t('mail.unsubscribe.sent'), tone: 'success' });
    return;
  }
  if (answer.url) {
    await checkAndOpen(answer.url, '');
    toast({ message: t('mail.unsubscribe.manual'), tone: 'info' });
    return;
  }
  toast({ message: t('mail.unsubscribe.failed', { reason: answer.reason }), tone: 'error' });
}

// ── Phishing ─────────────────────────────────────────────────────────────

/** Report phishing: tag it $phishing and move it to Junk (Undo brings it back). */
export async function reportPhishing(account: string, email: Email, set: MailboxSet | undefined): Promise<void> {
  if (!set) return;
  const ok = await confirmDialog({ title: t('mail.phishing.confirmTitle'), body: t('mail.phishing.confirmBody', { sender: addressLabel(email.from?.[0]) }), confirmLabel: t('mail.phishing.report'), danger: true });
  if (!ok) return;
  const done = await markJunk({ account, ids: [email.id], conversations: false, folder: null }, true, set.byRole, set.byId, t('mail.phishing.report'), true);
  if (!done) throw new Error(t('mail.phishing.noJunk'));
  toast({ message: t('mail.phishing.reported'), tone: 'success', undo: done.undo });
}

function notPhishing(account: string, email: Email): void {
  const done = applyUpdates(account, new Map([[email.id, { [`keywords/${KEYWORD.phishing}`]: null }]]), t('mail.phishing.notPhishing'));
  toast({ message: t('mail.phishing.cleared'), tone: 'success', undo: done.undo });
}

export function PhishingBanner({ account, email }: Readonly<{ account: string; email: Email }>) {
  return (
    <div class="mail-banner mail-banner-error" role="alert">
      <Icon name="shield-alert" size={16} />
      <span class="mail-banner-text">{t('mail.banner.phishing')}</span>
      <Button size="xs" variant="soft" onClick={() => notPhishing(account, email)}>
        {t('mail.phishing.notPhishing')}
      </Button>
    </div>
  );
}

// ── Read receipts ────────────────────────────────────────────────────────

const MDN = 'urn:ietf:params:jmap:mdn';

/** Whether Aird can send read receipts (the gateway lets MDN/send through only when it is set up for it). */
export function canSendReceipts(): boolean {
  return !!getEngine().session.value?.capabilities[MDN];
}

async function sendReceipt(account: string, email: Email): Promise<void> {
  const identity = identityFor(account, email);
  if (!identity) throw new Error(t('mail.banner.receiptFailed'));
  const [answer] = await getEngine().jmap([
    [
      'MDN/send',
      {
        accountId: account,
        identityId: identity.id,
        send: { r: { forEmailId: email.id, subject: t('mail.banner.receiptSubject', { subject: email.subject ?? '' }), disposition: { actionMode: 'manual-action', sendingMode: 'mdn-sent-manually', type: 'displayed' } } },
        onSuccessUpdateEmail: { '#r': { [`keywords/${KEYWORD.mdnSent}`]: true } },
      },
    ],
  ]);
  if (!(answer?.sent as Readonly<Record<string, unknown>> | undefined)?.r) throw new Error(t('mail.banner.receiptFailed'));
  toast({ message: t('mail.banner.receiptSent'), tone: 'success' });
}

/** The person asking for a read receipt, while it hasn't been answered and receipts aren't turned off. */
export function receiptAsker(email: Email, receipts: string | undefined): string | null {
  const receipt = receiptTo(email);
  if (!receipt || has(email.keywords, KEYWORD.mdnSent) || receipts === 'never') return null;
  return addressLabel(receipt);
}

export function ReceiptBanner({ account, email, asker }: Readonly<{ account: string; email: Email; asker: string }>) {
  const ignore = () => applyUpdates(account, new Map([[email.id, { [`keywords/${KEYWORD.mdnSent}`]: true }]]), t('mail.banner.receiptIgnored'));
  return (
    <div class="mail-banner mail-banner-info" role="status">
      <Icon name="mail-check" size={16} />
      <span class="mail-banner-text">{t('mail.banner.receipt', { name: asker })}</span>
      {canSendReceipts() ? (
        <Button size="xs" variant="soft" onClick={() => sendReceipt(account, email)}>
          {t('mail.banner.receiptSend')}
        </Button>
      ) : null}
      <Button size="xs" variant="ghost" onClick={ignore}>
        {t('mail.banner.receiptIgnore')}
      </Button>
    </div>
  );
}

// ── Scheduled ────────────────────────────────────────────────────────────

interface Pending {
  readonly sendAt: number;
  readonly submissionId: string | null;
  readonly timerId: string | null;
  readonly identityId: string;
}

/** Holds shorter than this are undo send, not a schedule. */
const UNDO_WINDOW_MS = 60_000;

async function pendingSend(account: string, emailId: string): Promise<Pending | null> {
  const engine = getEngine();
  const [, got] = await engine.jmap([
    ['EmailSubmission/query', { accountId: account, filter: { emailIds: [emailId], undoStatus: 'pending' } }],
    ['EmailSubmission/get', { accountId: account, '#ids': { resultOf: 0, path: '/ids' }, properties: ['id', 'emailId', 'identityId', 'sendAt', 'undoStatus'] }],
  ]);
  const now = Date.now();
  const list = (got?.list ?? []) as readonly { id: string; emailId?: string; identityId?: string; sendAt?: string; undoStatus?: string }[];
  const held = list.find((item) => item.emailId === emailId && item.undoStatus === 'pending' && Date.parse(item.sendAt ?? '') - now > UNDO_WINDOW_MS);
  if (held) return { sendAt: Date.parse(held.sendAt ?? ''), submissionId: held.id, timerId: null, identityId: held.identityId ?? '' };
  const timers = await engine.http.get<{ items: readonly { id: string; state: string; dueAt: string; payload: unknown }[] }>('/api/timers', { query: { kind: 'mail.send_later' } }).catch(() => ({ items: [] }));
  const timer = timers.items.find((item) => item.state === 'pending' && (item.payload as { emailId?: string } | null)?.emailId === emailId);
  return timer ? { sendAt: Date.parse(timer.dueAt), submissionId: null, timerId: timer.id, identityId: '' } : null;
}

/** "This message will be sent at …" with Cancel sending, for mail waiting to go. */
export function ScheduledBanner({ account, email, set }: Readonly<{ account: string; email: Email; set: MailboxSet | undefined }>) {
  const [pending, setPending] = useState<Pending | null>(null);
  const drafts = set?.byRole.get('drafts')?.id;
  const sent = set?.byRole.get('sent')?.id ?? null;
  const waiting = (!!drafts && has(email.mailboxIds, drafts)) || (!!sent && has(email.mailboxIds, sent));
  useEffect(() => {
    if (!waiting) return undefined;
    let live = true;
    pendingSend(account, email.id).then(
      (found) => live && setPending(found),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [account, email.id, waiting]);
  if (!pending || !drafts) return null;
  const cancel = async () => {
    await cancelScheduled(account, email.id, { drafts, sent }, pending.submissionId, pending.timerId, t('mail.banner.scheduledCancel'));
    setPending(null);
    toast({ message: t('mail.banner.scheduledCancelled'), tone: 'success' });
  };
  return (
    <div class="mail-banner mail-banner-info" role="status">
      <Icon name="calendar-clock" size={16} />
      <span class="mail-banner-text">{t('mail.banner.scheduled', { when: formatInstant(pending.sendAt, { dateStyle: 'full', timeStyle: 'short' }) })}</span>
      <Button size="xs" variant="soft" onClick={cancel}>
        {t('mail.banner.scheduledCancel')}
      </Button>
    </div>
  );
}

// ── Offline ──────────────────────────────────────────────────────────────

const online = signal(typeof navigator === 'undefined' ? true : navigator.onLine);
if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('online', () => (online.value = true));
  globalThis.addEventListener('offline', () => (online.value = false));
}

export function OfflineBanner() {
  if (online.value) return null;
  return (
    <div class="mail-banner mail-banner-warning" role="status">
      <Icon name="wifi-off" size={16} />
      <span class="mail-banner-text">{t('mail.banner.offline')}</span>
    </div>
  );
}

// ── First time ───────────────────────────────────────────────────────────

/** Address → how many messages from it there are (2 means "more than one"). */
const seenFrom = new Map<string, Promise<number>>();

function countFrom(account: string, address: string): Promise<number> {
  const key = `${account}\n${address}`;
  let pending = seenFrom.get(key);
  if (!pending) {
    pending = getEngine()
      .jmap([['Email/query', { accountId: account, filter: { from: address }, limit: 2, calculateTotal: false }]])
      .then(([answer]) => ((answer?.ids ?? []) as readonly string[]).length);
    pending.catch(() => seenFrom.delete(key));
    seenFrom.set(key, pending);
  }
  return pending;
}

/** "First time Ana has written to you": a plain-words note for a new sender (not yourself, not junk). */
export function FirstTimeNote({ account, email, me }: Readonly<{ account: string; email: Email; me: ReadonlySet<string> }>) {
  const from = email.from?.[0];
  const address = from?.email.toLowerCase() ?? '';
  const [first, setFirst] = useState(false);
  useEffect(() => {
    if (!address || me.has(address)) return undefined;
    let live = true;
    countFrom(account, address).then(
      (count) => live && setFirst(count <= 1),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [account, address]);
  if (!first || !from) return null;
  return (
    <p class="mail-safety-note" role="note">
      <Icon name="user" size={14} /> {t('mail.safety.firstTime', { name: addressLabel(from) })}
    </p>
  );
}
