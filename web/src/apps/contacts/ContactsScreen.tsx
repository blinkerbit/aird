// Contacts: books, groups and categories on the side, the A–Z list, and the
// open contact. /contacts?account=<id>&card=<id> opens a card.
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { Button } from '@kit/button';
import { Panes } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import type { RouteProps } from '@contracts/section';
import { formatLocale } from '@lib/time';
import { getSetting, navigate, t, useMe, useSetting } from '@shell';
import { setScreen } from './bridge';
import { ContactsContext, createUi, openDialog, useContacts, type ContactsData, type DialogState } from './context';
import { useAccounts, type Accounts } from './data/accounts';
import { useAddressBooks } from './data/books';
import { useCards } from './data/cards';
import { mailDomain } from './data/directory';
import { cardUrl, isGroup, newUid, type CardDraft } from './model/card';
import type { SortBy } from './model/sort';
import { BookDialog } from './parts/BookDialog';
import { ContactDetail } from './parts/ContactDetail';
import { ContactList } from './parts/ContactList';
import { DirectoryDialog } from './parts/DirectoryDialog';
import { DuplicatesDialog } from './parts/DuplicatesDialog';
import { Editor } from './parts/Editor';
import { ExportDialog } from './parts/ExportDialog';
import { GroupDetail } from './parts/GroupDetail';
import { GroupDialog } from './parts/GroupDialog';
import { ImportDialog } from './parts/ImportDialog';
import { Sidebar } from './parts/Sidebar';

function listUrl(account: string, primary: string | null): string {
  return account === primary ? '/contacts' : `/contacts?account=${encodeURIComponent(account)}`;
}

function Dialogs() {
  const data = useContacts();
  const state: DialogState | null = data.ui.dialog.value;
  if (!state) return null;
  const close = () => openDialog(data.ui, null);
  switch (state.kind) {
    case 'editor':
      return <Editor key={state.cardId ?? 'new'} cardId={state.cardId} org={state.org} preset={state.preset} onClose={close} />;
    case 'import':
      return <ImportDialog onClose={close} />;
    case 'export':
      return <ExportDialog ids={state.ids} onClose={close} />;
    case 'duplicates':
      return <DuplicatesDialog ids={state.ids} onClose={close} />;
    case 'book':
      return <BookDialog bookId={state.bookId} onClose={close} />;
    case 'group':
      return <GroupDialog memberIds={state.memberIds} onClose={close} />;
    case 'directory':
      return <DirectoryDialog onClose={close} />;
    default:
      return null;
  }
}

function Detail({ openId }: Readonly<{ openId: string }>) {
  const data = useContacts();
  const card = data.cards.byId.get(openId);
  if (card) return isGroup(card) ? <GroupDetail group={card} /> : <ContactDetail card={card} />;
  if (data.cards.status === 'loading' || data.cards.stale) {
    return (
      <div class="contacts-detail" aria-busy="true" aria-label={t('contacts.detail.loading')}>
        <Skeleton lines={6} avatar />
      </div>
    );
  }
  return (
    <EmptyState
      icon="contact"
      title={t('contacts.detail.gone')}
      body={t('contacts.detail.goneBody')}
      action={
        <Button variant="secondary" icon="arrow-left" onClick={() => data.open(null)}>
          {t('contacts.detail.backToList')}
        </Button>
      }
    />
  );
}

function NothingOpen() {
  const data = useContacts();
  const people = data.cards.cards.filter((card) => !isGroup(card)).length;
  if (!people) return null;
  return <EmptyState icon="contact" title={t('contacts.detail.none')} body={t('contacts.detail.noneBody')} />;
}

/** A new contact asked for by URL (/contacts?new=1&email=…&name=…, from "Open in Contacts"). */
function presetFrom(query: Readonly<Record<string, string>>): CardDraft | null {
  if (query.new !== '1') return null;
  const email = query.email?.trim() ?? '';
  const name = query.name?.trim() ?? '';
  if (!email && !name) return null;
  return {
    '@type': 'Card',
    version: '1.0',
    uid: newUid(),
    ...(name ? { name: { full: name } } : {}),
    ...(email ? { emails: { e1: { address: email } } } : {}),
  };
}

function ContactsFor({ account, accounts, openId, query }: Readonly<{ account: string; accounts: Accounts; openId: string | null; query: Readonly<Record<string, string>> }>) {
  const books = useAddressBooks(account);
  const cards = useCards(account);
  const [sortSetting] = useSetting<SortBy | null>('contacts.sort');
  const me = useMe();
  const ui = useMemo(() => createUi(getSetting<string | null>('contacts.book') ?? null), [account]);
  const searchRef = useRef<HTMLInputElement>(null);
  const latest = useRef(cards);
  latest.current = cards;

  // A remembered book that is gone (or belongs to another account) shows everything.
  const bookIds = books.books.map((book) => book.id).join(' ');
  useEffect(() => {
    const chosen = ui.filter.value.book;
    if (books.status === 'ready' && chosen && !books.books.some((book) => book.id === chosen)) ui.filter.value = { ...ui.filter.value, book: null };
  }, [books.status, bookIds, ui]);

  const data = useMemo<ContactsData>(
    () => ({
      account,
      accounts: accounts.list,
      mailAccount: accounts.mail,
      calendarAccount: accounts.calendar,
      books,
      cards,
      sortBy: sortSetting === 'last' ? 'last' : 'first',
      locale: formatLocale(),
      domain: mailDomain(me?.mail.primary),
      ui,
      open: (id, replace = false) => navigate(id ? cardUrl(account, id) : listUrl(account, accounts.primary), { replace }),
    }),
    [account, accounts, books, cards, sortSetting, me?.mail.primary, ui],
  );

  const preset = presetFrom(query);
  useEffect(() => {
    if (!preset) return;
    openDialog(ui, { kind: 'editor', cardId: null, preset });
    navigate(listUrl(account, accounts.primary), { replace: true });
  }, [query.new, query.email, query.name]);

  useEffect(() => {
    setScreen({
      account,
      cards: () => latest.current.cards,
      openDialog: (state) => openDialog(ui, state),
      focusSearch: () => searchRef.current?.focus(),
      openCard: (id) => data.open(id),
    });
    return () => setScreen(null);
  }, [account, ui, data]);

  return (
    <ContactsContext.Provider value={data}>
      <Panes
        class="contacts-screen"
        aside={<Sidebar />}
        asideLabel={t('contacts.aside.label')}
        asideOpen={ui.asideOpen.value}
        onAsideClose={() => {
          ui.asideOpen.value = false;
        }}
        list={<ContactList openId={openId} searchRef={searchRef} />}
        detail={openId ? <Detail key={openId} openId={openId} /> : null}
        empty={<NothingOpen />}
      />
      <Dialogs />
    </ContactsContext.Provider>
  );
}

export default function ContactsScreen({ query }: Readonly<RouteProps>) {
  const accounts = useAccounts();
  if (accounts.status === 'loading') {
    return (
      <div class="contacts-screen contacts-loading" aria-busy="true" aria-label={t('contacts.list.loading')}>
        <h1 class="sr-only">{t('contacts.title')}</h1>
        <Skeleton lines={8} avatar />
      </div>
    );
  }
  if (accounts.status === 'error') {
    return (
      <div class="contacts-screen">
        <h1 class="sr-only">{t('contacts.title')}</h1>
        <ErrorState title={t('contacts.error.session')} body={accounts.error?.message} onRetry={accounts.retry} />
      </div>
    );
  }
  const requested = query.account && accounts.list.some((item) => item.id === query.account) ? query.account : null;
  const account = requested ?? accounts.primary;
  if (!account) {
    return (
      <div class="contacts-screen">
        <h1 class="sr-only">{t('contacts.title')}</h1>
        <EmptyState icon="contact" title={t('contacts.error.noAccount')} body={t('contacts.error.noAccountBody')} />
      </div>
    );
  }
  return (
    <>
      <h1 class="sr-only">{t('contacts.title')}</h1>
      <ContactsFor key={account} account={account} accounts={accounts} openId={query.card ?? null} query={query} />
    </>
  );
}
