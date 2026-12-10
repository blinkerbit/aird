// The invisible loaders every Mail screen mounts: each account's folders and
// identities, shared through signals (state/context, data/identities), so the
// list, the reader, the composer and Settings all see the same live data.
import { Fragment } from 'preact';
import { useEffect } from 'preact/hooks';
import { publishMailboxes } from '../state/context';
import type { MailAccount } from './accounts';
import { IdentityLoader } from './identities';
import { useMailboxes } from './mailboxes';
import type { Mailbox } from './types';

/** What about a folder shows anywhere: a change in it re-publishes the set. */
const describe = (box: Mailbox) => [box.id, box.name, box.parentId, box.role, box.unreadEmails, box.totalEmails, box.unreadThreads, box.sortOrder, box.isSubscribed].join(':');

function MailboxLoader({ account }: Readonly<{ account: string }>) {
  const set = useMailboxes(account);
  const fingerprint = [set.status, set.stale, set.list.map(describe).join(',')].join('|');
  useEffect(() => publishMailboxes(set), [fingerprint]);
  return null;
}

export function MailLoaders({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  return (
    <>
      {accounts.map((account) => (
        <Fragment key={account.id}>
          <MailboxLoader account={account.id} />
          <IdentityLoader account={account.id} />
        </Fragment>
      ))}
    </>
  );
}
