// Mail: folders, the message list and the reading pane (or the composer).
// Where Mail is lives in the URL (state/route), so links, Back and
// notifications all land in the right place; the screen never remounts while
// moving around inside Mail.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { isEngineError } from '@engine';
import { Panes } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { Button } from '@kit/button';
import { t, useMe, getSetting } from '@shell';
import { loadSession, useMailAccounts } from './data/accounts';
import { MailLoaders } from './data/loaders';
import { myAddresses } from './data/identities';
import { MailDialogs, useDialogHost } from './pickers/host';
import { MailLive, mailboxSets, mailView } from './state/context';
import { go, readRoute, type MailRoute } from './state/route';
import { holdPresence, watchPresence } from './state/presence';
import { composeValue } from './state/compose-route';
import { ListPane } from './list/ListPane';
import { ScheduledPane } from './list/ScheduledPane';
import { SelectionView } from './list/SelectionView';
import { Sidebar } from './sidebar/Sidebar';
import { Reader } from './reader/Reader';
import { composerInPane } from './reader/reply';
import { ComposeHost, ComposerSlot } from './compose/Slot';
import { SoloDone } from './compose/Windows';
import { openComposer } from './state/windows';
import { AwayBanner } from './settings/AwayBanner';
import { registerMailIcons } from './icons';

registerMailIcons();

/** The panes' classes: one pane when there's no reading pane and nothing open; the reading pane below the list when asked. */
function panesClass(noPane: boolean, open: boolean): string {
  const below = getSetting<string>('mail.panes') === 'bottom' ? ' mail-panes-bottom' : '';
  return `${noPane && !open ? 'mail-panes mail-panes-single' : 'mail-panes'}${below}`;
}

function EmptyReader() {
  return <EmptyState icon="mail-open" title={t('mail.reader.nothingOpen')} body={t('mail.reader.nothingOpenHint')} />;
}

/** Why the session didn't load: Aird's gateway says so when the person has no mailbox (only Aird makes them). */
function sessionProblem(error: unknown): 'failed' | 'noMailbox' {
  return isEngineError(error) && error.gateway === 'urn:aird:gateway:noMailbox' ? 'noMailbox' : 'failed';
}

/** Two Mail tiles can be open: only one shows the dialogs actions open. */
function DialogsSlot({ live }: Readonly<{ live: boolean }>) {
  return useDialogHost(live) ? <MailDialogs /> : null;
}

export default function MailScreen({ query, live = true }: Readonly<RouteProps & { live?: boolean }>) {
  const route: MailRoute = useMemo(() => readRoute(query), [JSON.stringify(query)]);
  const liveRef = useRef(live);
  liveRef.current = live;
  const me = useMe();
  const { accounts, primary, session } = useMailAccounts();
  const [sessionError, setSessionError] = useState<false | 'failed' | 'noMailbox'>(false);
  const [asideOpen, setAsideOpen] = useState(false);
  const sets = mailboxSets.value;
  const accountIds = accounts.map((account) => account.id).join(',');

  useEffect(() => {
    loadSession().catch((error: unknown) => setSessionError(sessionProblem(error)));
  }, []);
  useEffect(() => {
    if (!accounts.length) return;
    const shared = accounts.filter((account) => !account.isPersonal).map((account) => account.id);
    if (shared.length && me) watchPresence(shared, me.user.username);
  }, [accountIds]);
  useEffect(() => holdPresence(), []);
  useEffect(() => {
    if (!live) return;
    return () => {
      if (!liveRef.current) return;
      mailView.value = null;
    };
  }, [live]);

  const addresses = myAddresses();
  const meSet = useMemo(() => {
    const out = new Set(addresses);
    if (me?.mail.primary) out.add(me.mail.primary.toLowerCase());
    for (const shared of me?.mail.shared ?? []) out.add(shared.address.toLowerCase());
    return out;
  }, [addresses.size, me?.mail.primary]);

  if (sessionError === 'noMailbox' && !session) {
    return <EmptyState icon="mail-x" title={t('mail.session.noMailbox')} body={t('mail.session.noMailboxHint')} />;
  }
  if (sessionError && !session) {
    return <ErrorState title={t('mail.session.failed')} body={t('mail.session.failedHint')} onRetry={() => loadSession().then(() => setSessionError(false), (error: unknown) => setSessionError(sessionProblem(error)))} />;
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
  // A composer opened full screen gives the screen back when it closes (a message open full screen stays so).
  const closeCompose = () => go(route, { compose: null, ...(route.email ? {} : { reader: null }) });
  const compose = () => openComposer(composeValue({ mode: 'new', account: null, emailId: null }), route);
  const noPane = getSetting<string>('mail.panes') === 'list';

  let detail = null;
  // A reply docked in the reader keeps the reader; the reader shows the composer under the messages.
  if (composerInPane(route)) detail = <ComposerSlot key={route.compose} route={route} accounts={accounts} sets={sets} onClose={closeCompose} />;
  else if (route.email) detail = <Reader key={`${openAccount}\n${route.email}`} route={route} account={openAccount} emailId={route.email} sets={sets} me={meSet} onClose={close} />;

  // A popped-out window: only the composer or the message, then a note that it's done.
  if (route.solo) {
    return (
      <MailLive.Provider value={live}>
      <div class="mail-screen mail-solo">
        <MailLoaders accounts={accounts} />
        <DialogsSlot live={live} />
        <ComposeHost route={route} query={query} />
        {detail ?? <SoloDone />}
      </div>
      </MailLive.Provider>
    );
  }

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
  const list =
    route.view === 'all:scheduled' ? (
      <ScheduledPane route={route} accounts={accounts} sets={sets} onMenu={() => setAsideOpen(true)} />
    ) : (
      <ListPane route={route} accounts={accounts} sets={sets} me={meSet} onMenu={() => setAsideOpen(true)} onCompose={compose} />
    );

  return (
    <MailLive.Provider value={live}>
    <div class="mail-screen">
      <MailLoaders accounts={accounts} />
      <DialogsSlot live={live} />
      <ComposeHost route={route} query={query} />
      {primary ? <AwayBanner account={primary.id} /> : null}
      <Panes
        class={panesClass(noPane, detail !== null)}
        aside={sidebar}
        asideLabel={t('mail.sidebar.label')}
        asideOpen={asideOpen}
        onAsideClose={() => setAsideOpen(false)}
        list={full ? detail : list}
        detail={full ? null : detail}
        empty={
          noPane ? null : <SelectionView><div class="mail-empty-reader">
            <EmptyReader />
            <Button variant="ghost" icon="square-pen" onClick={compose}>
              {t('mail.compose.new')}
            </Button>
          </div></SelectionView>
        }
      />
    </div>
    </MailLive.Provider>
  );
}

