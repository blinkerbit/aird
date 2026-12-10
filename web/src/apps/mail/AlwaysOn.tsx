// Mail on every page (for people who may use it): the nav badge counts unread
// mail in the Inbox, and a new-mail notice offers Open and Mark read.
//
// It also keeps each account's folders and identities open, with the same
// queries the Mail screen makes. The Mail screen can remount (the shell swaps
// its screens once it knows who is signed in), and a query closed and opened
// again can come back without its records; held open here, they stay.
import { useEffect } from 'preact/hooks';
import type { Notify } from '@contracts/wire.generated';
import { getEngine, useQuery } from '@engine';
import { toast } from '@kit/toast';
import { getSetting, navigate, registerNoticeRenderer, setBadge, t, useMe } from '@shell';
import { loadSession, useMailAccounts } from './data/accounts';
import { useMailboxes } from './data/mailboxes';
import { IDENTITY_PROPS } from './data/props';
import { KEYWORD, whereOf } from './data/types';

/** Renders nothing: holds one account's folders and identities open. */
function KeepLoaded({ account }: Readonly<{ account: string }>) {
  useMailboxes(account);
  useQuery({ ...whereOf(account, 'Identity'), properties: IDENTITY_PROPS });
  return null;
}

function InboxBadge({ account }: Readonly<{ account: string }>) {
  const box = useMailboxes(account).byRole.get('inbox');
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
  const { accounts, primary } = useMailAccounts();
  useEffect(() => {
    if (allowed) loadSession().catch(() => undefined);
  }, [allowed]);
  useEffect(() => registerNoticeRenderer('mail.new', showNewMail), []);
  if (!allowed) return null;
  return (
    <>
      {primary ? <InboxBadge account={primary.id} /> : null}
      {accounts.map((account) => (
        <KeepLoaded key={account.id} account={account.id} />
      ))}
    </>
  );
}
