// Mail on every page (for people who may use it): the nav badge counts unread
// mail in the Inbox, and a new-mail notice offers Open and Mark read.
import { useEffect } from 'preact/hooks';
import type { Notify } from '@contracts/wire.generated';
import { getEngine, useQuery } from '@engine';
import { toast } from '@kit/toast';
import { getSetting, navigate, registerNoticeRenderer, setBadge, t, useMe } from '@shell';
import { loadSession, useMailAccounts } from './data/accounts';
import { KEYWORD, whereOf, type Mailbox } from './data/types';

function InboxBadge({ account }: Readonly<{ account: string }>) {
  const query = useQuery({ ...whereOf(account, 'Mailbox'), filter: { role: 'inbox' }, properties: ['id', 'role', 'unreadEmails', 'unreadThreads'] });
  const id = query.ids.find((item): item is string => !!item);
  const box = id ? getEngine().record<Mailbox>(whereOf(account, 'Mailbox'), id).value : null;
  const conversations = getSetting<boolean>('mail.conversations') ?? true;
  const count = (conversations ? box?.unreadThreads : box?.unreadEmails) ?? 0;
  useEffect(() => setBadge('mail', count), [count]);
  useEffect(() => () => setBadge('mail', 0), []);
  return null;
}

function showNewMail(notice: Notify): boolean {
  const ref = notice.entity;
  if (ref?.kind !== 'mail.email' || !ref.accountId) return false;
  const account = ref.accountId;
  const url = notice.url;
  toast({
    message: notice.body ? `${notice.title}: ${notice.body}` : notice.title,
    tone: 'info',
    ...(url ? { action: { label: t('mail.notice.open'), run: () => navigate(url) } } : {}),
    actions: [
      {
        label: t('mail.notice.markRead'),
        run: () => {
          getEngine().change({ ...whereOf(account, 'Email'), update: { [ref.id]: { [`keywords/${KEYWORD.seen}`]: true } }, label: t('mail.action.markRead') });
        },
      },
    ],
  });
  return true;
}

export default function MailAlwaysOn() {
  const me = useMe();
  const allowed = !!me?.flags.mail_gateway;
  const { primary } = useMailAccounts();
  useEffect(() => {
    if (allowed) loadSession().catch(() => undefined);
  }, [allowed]);
  useEffect(() => registerNoticeRenderer('mail.new', showNewMail), []);
  return allowed && primary ? <InboxBadge account={primary.id} /> : null;
}
