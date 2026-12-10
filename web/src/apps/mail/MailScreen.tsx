// Mail: folders, the message list and the reading pane (or the composer).
// Where Mail is lives in the URL (state/route), so links, Back and
// notifications all land in the right place; the screen never remounts while
// moving around inside Mail.
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Panes } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { Button } from '@kit/button';
import { t, useMe, getSetting } from '@shell';
import { loadSession, useMailAccounts } from './data/accounts';
import { useMailboxes } from './data/mailboxes';
import { loadIdentitiesFor, myAddresses } from './data/identities';
import { mailboxSets, mailView, publishMailboxes } from './state/context';
import { go, readRoute, type MailRoute } from './state/route';
import { stopPresence, watchPresence } from './state/presence';
import { composeValue } from './state/compose-route';
import { ListPane } from './list/ListPane';
import { Sidebar } from './sidebar/Sidebar';
import { Reader } from './reader/Reader';
import { Composer } from './compose/Composer';

/** Loads one account's folders and shares them (one per account, rendered invisibly). */
function MailboxLoader({ account }: Readonly<{ account: string }>) {
  const set = useMailboxes(account);
  const fingerprint = `${set.status}|${set.stale}|${set.list.map((box) => `${box.id}:${box.name}:${box.parentId}:${box.role}:${box.unreadEmails}:${box.totalEmails}:${box.unreadThreads}:${box.sortOrder}:${box.isSubscribed}`).join(',')}`;
  useEffect(() => publishMailboxes(set), [fingerprint]);
  return null;
}

function EmptyReader() {
  return <EmptyState icon="mail-open" title={t('mail.reader.nothingOpen')} body={t('mail.reader.nothingOpenHint')} />;
}

export default function MailScreen({ query }: Readonly<RouteProps>) {
  const route: MailRoute = useMemo(() => readRoute(query), [JSON.stringify(query)]);
  const me = useMe();
  const { accounts, primary, session } = useMailAccounts();
  const [sessionError, setSessionError] = useState(false);
  const [asideOpen, setAsideOpen] = useState(false);
  const sets = mailboxSets.value;
  const accountIds = accounts.map((account) => account.id).join(',');

  useEffect(() => {
    loadSession().catch(() => setSessionError(true));
  }, []);
  useEffect(() => {
    if (!accounts.length) return;
    loadIdentitiesFor(accounts.map((account) => account.id));
    const shared = accounts.filter((account) => !account.isPersonal).map((account) => account.id);
    if (shared.length && me) watchPresence(shared, me.user.username);
  }, [accountIds]);
  useEffect(() => () => stopPresence(), []);
  useEffect(() => () => {
    mailView.value = null;
  }, []);

  const addresses = myAddresses();
  const meSet = useMemo(() => {
    const out = new Set(addresses);
    if (me?.mail.primary) out.add(me.mail.primary.toLowerCase());
    for (const shared of me?.mail.shared ?? []) out.add(shared.address.toLowerCase());
    return out;
  }, [addresses.size, me?.mail.primary]);

  if (sessionError && !session) {
    return <ErrorState title={t('mail.session.failed')} body={t('mail.session.failedHint')} onRetry={() => loadSession().then(() => setSessionError(false), () => setSessionError(true))} />;
  }
  if (!session) {
    return (
      <div class="mail-screen mail-screen-loading" aria-busy="true" aria-label={t('mail.session.loading')}>
        <Skeleton lines={10} avatar />
      </div>
    );
  }
  if (!accounts.length) {
    return <EmptyState icon="mail-x" title={t('mail.session.noMailbox')} body={t('mail.session.noMailboxHint')} />;
  }

  const listAccount = route.account ?? primary?.id ?? accounts[0]?.id ?? '';
  const openAccount = route.emailAccount ?? listAccount;
  const close = () => go(route, { email: null, emailAccount: null, reader: null });
  const closeCompose = () => go(route, { compose: null });
  const compose = () => go(route, { compose: composeValue({ mode: 'new', account: null, emailId: null }) });
  const noPane = getSetting<string>('mail.panes') === 'list';

  let detail = null;
  if (route.compose) detail = <Composer key={route.compose} route={route} accounts={accounts} sets={sets} onClose={closeCompose} />;
  else if (route.email) detail = <Reader key={`${openAccount}\n${route.email}`} route={route} account={openAccount} emailId={route.email} sets={sets} me={meSet} onClose={close} />;

  const sidebar = (
    <Sidebar
      route={route}
      accounts={accounts}
      sets={sets}
      onCompose={() => {
        setAsideOpen(false);
        compose();
      }}
      onPicked={() => setAsideOpen(false)}
    />
  );
  const full = detail && (route.reader === 'full' || noPane);
  const list = <ListPane route={route} accounts={accounts} sets={sets} me={meSet} onMenu={() => setAsideOpen(true)} onCompose={compose} />;

  return (
    <div class="mail-screen">
      {accounts.map((account) => (
        <MailboxLoader key={account.id} account={account.id} />
      ))}
      <Panes
        class="mail-panes"
        aside={sidebar}
        asideLabel={t('mail.sidebar.label')}
        asideOpen={asideOpen}
        onAsideClose={() => setAsideOpen(false)}
        list={full ? detail : list}
        detail={full ? null : detail}
        empty={
          <div class="mail-empty-reader">
            <EmptyReader />
            <Button variant="ghost" icon="square-pen" onClick={compose}>
              {t('mail.compose.new')}
            </Button>
          </div>
        }
      />
    </div>
  );
}

