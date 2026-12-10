// Scheduled mail: messages waiting to go out, held by the mail server (a
// pending EmailSubmission, up to 7 days) or by Aird's timer queue (send later
// beyond that). Each can be rescheduled, opened to edit (which takes it off
// the schedule), or taken off the schedule (back to Drafts).
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import { useBreakpoint } from '@kit/layout';
import { t } from '@shell';
import type { Timer } from '@contracts/wire.generated';
import type { MailAccount } from '../data/accounts';
import type { MailboxSet } from '../data/mailboxes';
import type { EmailAddress } from '../data/types';
import { cancelScheduled, scheduleSaved, type Boxes } from '../compose/send';
import { ask } from '../pickers/host';
import { snoozePresets, WhenPicker } from '../pickers/WhenPicker';
import { go, type MailRoute } from '../state/route';
import { addressLabel } from './MailRow';

export interface ScheduledItem {
  readonly account: string;
  readonly emailId: string;
  readonly identityId: string;
  readonly sendAt: number;
  readonly submissionId: string | null;
  readonly timerId: string | null;
  readonly subject: string;
  readonly to: readonly EmailAddress[];
}

/** Ignore holds this short: that is undo send, not a schedule. */
const UNDO_WINDOW_MS = 60_000;

export async function loadScheduled(accounts: readonly MailAccount[]): Promise<ScheduledItem[]> {
  const engine = getEngine();
  const out: Omit<ScheduledItem, 'subject' | 'to'>[] = [];
  const now = Date.now();
  for (const account of accounts.filter((item) => item.canSubmit)) {
    const [, got] = await engine.jmap([
      ['EmailSubmission/query', { accountId: account.id, filter: { undoStatus: 'pending' } }],
      ['EmailSubmission/get', { accountId: account.id, '#ids': { resultOf: 0, path: '/ids' }, properties: ['id', 'emailId', 'identityId', 'sendAt', 'undoStatus'] }],
    ]);
    for (const submission of (got?.list as readonly { id: string; emailId: string; identityId: string; sendAt?: string; undoStatus?: string }[] | undefined) ?? []) {
      const sendAt = Date.parse(submission.sendAt ?? '');
      if (submission.undoStatus === 'pending' && sendAt - now > UNDO_WINDOW_MS) out.push({ account: account.id, emailId: submission.emailId, identityId: submission.identityId, sendAt, submissionId: submission.id, timerId: null });
    }
  }
  const timers = await engine.http.get<{ items: Timer[] }>('/api/timers', { query: { kind: 'mail.send_later' } }).catch(() => ({ items: [] as Timer[] }));
  for (const timer of timers.items) {
    if (timer.state !== 'pending') continue;
    const payload = timer.payload as { accountId?: string; emailId?: string; identityId?: string };
    if (!payload.accountId || !payload.emailId || !accounts.some((item) => item.id === payload.accountId)) continue;
    out.push({ account: payload.accountId, emailId: payload.emailId, identityId: payload.identityId ?? '', sendAt: Date.parse(timer.dueAt), submissionId: null, timerId: timer.id });
  }
  const byAccount = new Map<string, string[]>();
  for (const item of out) byAccount.set(item.account, [...(byAccount.get(item.account) ?? []), item.emailId]);
  const details = new Map<string, { subject: string; to: readonly EmailAddress[] }>();
  for (const [account, ids] of byAccount) {
    const [result] = await engine.jmap([['Email/get', { accountId: account, ids, properties: ['subject', 'to', 'cc', 'bcc'] }]]);
    for (const email of (result?.list as readonly { id: string; subject?: string | null; to?: EmailAddress[] | null; cc?: EmailAddress[] | null; bcc?: EmailAddress[] | null }[] | undefined) ?? []) {
      details.set(`${account}\n${email.id}`, { subject: email.subject ?? '', to: [...(email.to ?? []), ...(email.cc ?? []), ...(email.bcc ?? [])] });
    }
  }
  return out
    .map((item) => ({ ...item, subject: details.get(`${item.account}\n${item.emailId}`)?.subject ?? '', to: details.get(`${item.account}\n${item.emailId}`)?.to ?? [] }))
    .sort((a, b) => a.sendAt - b.sendAt);
}

export interface ScheduledPaneProps {
  readonly route: MailRoute;
  readonly accounts: readonly MailAccount[];
  readonly sets: ReadonlyMap<string, MailboxSet>;
  readonly onMenu: () => void;
}

export function ScheduledPane({ route, accounts, sets, onMenu }: ScheduledPaneProps) {
  const size = useBreakpoint();
  const [items, setItems] = useState<readonly ScheduledItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const accountIds = accounts.map((account) => account.id).join(',');

  const load = () => {
    setFailed(false);
    loadScheduled(accounts)
      .then(setItems)
      .catch(() => setFailed(true));
  };
  useEffect(load, [accountIds]);

  const boxesOf = (account: string): Boxes | null => {
    const set = sets.get(account);
    const drafts = set?.byRole.get('drafts')?.id;
    if (!drafts) return null;
    return { drafts, sent: set?.byRole.get('sent')?.id ?? null };
  };

  const unschedule = async (item: ScheduledItem): Promise<boolean> => {
    const boxes = boxesOf(item.account);
    if (!boxes) {
      toast({ message: t('mail.error.foldersLoading'), tone: 'warning' });
      return false;
    }
    await cancelScheduled(item.account, item.emailId, boxes, item.submissionId, item.timerId, t('mail.scheduled.cancelLabel', { subject: item.subject || t('mail.list.noSubject') }));
    return true;
  };

  const act = async (item: ScheduledItem, kind: 'cancel' | 'edit' | 'reschedule') => {
    const key = `${item.account}\n${item.emailId}`;
    let at: number | null = null;
    if (kind === 'reschedule') {
      at = await ask<number>((done) => <WhenPicker title={t('mail.scheduled.rescheduleTitle')} presets={snoozePresets()} onDone={done} />);
      if (at === null) return;
    }
    setBusy(key);
    try {
      if (!(await unschedule(item))) return;
      if (kind === 'reschedule' && at !== null) {
        const boxes = boxesOf(item.account);
        const account = accounts.find((entry) => entry.id === item.account);
        if (!boxes || !account) return;
        await scheduleSaved(item.account, item.emailId, item.identityId, at, boxes, account.maxDelayedSend, t('mail.scheduled.rescheduleLabel'));
        toast({ message: t('mail.scheduled.rescheduled', { when: formatInstant(at, { dateStyle: 'medium', timeStyle: 'short' }) }), tone: 'success' });
      } else if (kind === 'edit') {
        go(route, { compose: `draft:${item.account}:${item.emailId}` });
      } else {
        toast({ message: t('mail.scheduled.canceled'), tone: 'success', action: { label: t('mail.scheduled.openDraft'), run: () => go(route, { compose: `draft:${item.account}:${item.emailId}` }) } });
      }
    } catch {
      toast({ message: t('mail.scheduled.failed'), tone: 'error' });
    } finally {
      setBusy(null);
      load();
    }
  };

  return (
    <div class="mail-list-pane mail-scheduled">
      <div class="mail-list-head">
        {size !== 'desktop' ? <IconButton icon="menu" label={t('mail.sidebar.open')} onClick={onMenu} /> : null}
        <h2 class="mail-list-title">{t('mail.view.scheduled')}</h2>
        <IconButton icon="refresh" label={t('mail.scheduled.refresh')} variant="ghost" onClick={load} />
      </div>
      {failed ? <ErrorState title={t('mail.scheduled.loadFailed')} onRetry={load} /> : null}
      {!items && !failed ? <Skeleton lines={5} /> : null}
      {items && !items.length ? <EmptyState icon="calendar-clock" title={t('mail.scheduled.empty')} body={t('mail.scheduled.emptyHint')} /> : null}
      {items?.length ? (
        <ul class="mail-scheduled-list" aria-label={t('mail.view.scheduled')}>
          {items.map((item) => {
            const key = `${item.account}\n${item.emailId}`;
            const working = busy === key;
            return (
              <li key={key} class="mail-scheduled-item" aria-busy={working ? 'true' : 'false'}>
                <div class="mail-scheduled-main">
                  <span class="mail-scheduled-to">{item.to.length ? item.to.map((person) => addressLabel(person)).join(', ') : t('mail.list.noRecipients')}</span>
                  <span class="mail-scheduled-subject">{item.subject || t('mail.list.noSubject')}</span>
                  <span class="mail-scheduled-when">
                    {t(item.timerId ? 'mail.scheduled.byAird' : 'mail.scheduled.byServer', { when: formatInstant(item.sendAt, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) })}
                  </span>
                </div>
                <div class="mail-scheduled-actions">
                  <Button size="sm" variant="ghost" icon="clock" disabled={working} onClick={() => act(item, 'reschedule')}>
                    {t('mail.scheduled.reschedule')}
                  </Button>
                  <Button size="sm" variant="ghost" icon="pencil" disabled={working} onClick={() => act(item, 'edit')}>
                    {t('mail.scheduled.edit')}
                  </Button>
                  <Button size="sm" variant="ghost" icon="x" disabled={working} onClick={() => act(item, 'cancel')}>
                    {t('mail.scheduled.cancel')}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
