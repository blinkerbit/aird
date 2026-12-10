// The side list: accounts, address books, groups, categories and tools.
import { useMemo } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { promptDialog } from '@kit/dialog';
import { Select } from '@kit/field';
import { Icon } from '@kit/icons';
import type { IconName } from '@contracts/ui';
import { useBreakpoint } from '@kit/layout';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import type { ComponentChildren } from 'preact';
import { navigate, setSetting, t } from '@shell';
import { groupsOf, openDialog, useContacts, type ContactsData } from '../context';
import { canWrite, setDefaultBook, type AddressBook } from '../data/books';
import { renameCategory, setCategory } from '../data/changes';
import { trustedBookId } from '../data/trusted';
import { cardName, isGroup, keywordsOf, type Card } from '../model/card';
import { NO_FILTER, type ListFilter } from '../model/filters';
import { deleteWithUndo, emailCards } from '../ops';
import { membersOf } from '../visible';
import { removeBook } from './BookDialog';

function Item({
  icon,
  label,
  count,
  current,
  hint,
  menu,
  onClick,
}: Readonly<{ icon: IconName; label: string; count?: number; current: boolean; hint?: string; menu?: MenuEntry[]; onClick: () => void }>) {
  return (
    <li class="contacts-aside-item" data-current={current ? '' : undefined}>
      <button type="button" class="contacts-aside-button" aria-current={current ? 'page' : undefined} onClick={onClick}>
        <Icon name={icon} size={16} />
        <span class="contacts-aside-label">
          <span class="contacts-aside-name">{label}</span>
          {hint ? <span class="contacts-aside-hint text-fg-muted">{hint}</span> : null}
        </span>
        {count === undefined ? null : <span class="contacts-aside-count text-fg-muted">{count}</span>}
      </button>
      {menu?.length ? <MenuButton entries={menu} label={t('contacts.aside.menuFor', { name: label })} icon="more" size="xs" variant="ghost" class="contacts-aside-menu" /> : null}
    </li>
  );
}

function Section({ title, action, children }: Readonly<{ title: string; action?: ComponentChildren; children: ComponentChildren }>) {
  return (
    <section class="contacts-aside-section" aria-label={title}>
      <div class="contacts-aside-heading">
        <h3 class="contacts-aside-title text-fg-muted">{title}</h3>
        {action}
      </div>
      <ul class="contacts-aside-list">{children}</ul>
    </section>
  );
}

function bookMenu(data: ContactsData, book: AddressBook): MenuEntry[] {
  const entries: MenuEntry[] = [{ id: 'edit', label: t('contacts.book.editEllipsis'), icon: 'pencil', run: () => openDialog(data.ui, { kind: 'book', bookId: book.id }) }];
  if (!book.isDefault && canWrite(book)) {
    entries.push({
      id: 'default',
      label: t('contacts.book.makeDefault'),
      icon: 'star',
      run: async () => {
        await setDefaultBook(data.account, book.id);
        await data.books.refresh();
        toast({ message: t('contacts.book.isDefault', { name: book.name }), tone: 'success' });
      },
    });
  }
  if (!book.isDefault && book.myRights?.mayDelete !== false) entries.push({ kind: 'separator' }, { id: 'delete', label: t('contacts.book.deleteEllipsis'), icon: 'trash', danger: true, run: () => removeBook(data, book) });
  return entries;
}

function groupMenu(data: ContactsData, group: Card): MenuEntry[] {
  const members = membersOf(group, data.cards.byUid, data.cards.byId);
  return [
    { id: 'email', label: t('contacts.group.emailAll'), icon: 'mail', disabled: !members.length, run: () => emailCards(members) },
    { id: 'open', label: t('contacts.group.details'), icon: 'info', run: () => data.open(group.id) },
    { kind: 'separator' },
    { id: 'delete', label: t('contacts.group.delete'), icon: 'trash', danger: true, run: () => deleteWithUndo(data, [group]) },
  ];
}

async function renameWord(data: ContactsData, word: string): Promise<void> {
  const next = await promptDialog({
    title: t('contacts.category.renameTitle'),
    label: t('contacts.category.name'),
    value: word,
    confirmLabel: t('contacts.category.rename'),
    validate: (text) => (text.trim() ? null : t('contacts.category.nameNeeded')),
  });
  const name = next?.trim();
  if (!name || name === word) return;
  const label = t('contacts.category.renamed', { from: word, to: name });
  const handle = renameCategory(data.account, data.cards.cards, word, name, label);
  if (!handle) return;
  if (data.ui.filter.value.category === word) data.ui.filter.value = { ...data.ui.filter.value, category: name };
  toast({ message: label, undo: () => handle.undo() });
  await handle.queued;
}

async function deleteWord(data: ContactsData, word: string): Promise<void> {
  const cards = data.cards.cards.filter((card) => keywordsOf(card).includes(word));
  const label = t('contacts.category.deleted', { name: word });
  const handle = setCategory(data.account, cards, word, false, label);
  if (!handle) return;
  if (data.ui.filter.value.category === word) data.ui.filter.value = { ...data.ui.filter.value, category: null };
  toast({ message: label, undo: () => handle.undo() });
  await handle.queued;
}

function categoryMenu(data: ContactsData, word: string): MenuEntry[] {
  return [
    { id: 'rename', label: t('contacts.category.renameEllipsis'), icon: 'pencil', run: () => renameWord(data, word) },
    { id: 'delete', label: t('contacts.category.delete'), icon: 'trash', danger: true, run: () => deleteWord(data, word) },
  ];
}

function useCounts(cards: readonly Card[]): { books: Map<string, number>; categories: Map<string, number>; people: number } {
  return useMemo(() => {
    const books = new Map<string, number>();
    const categories = new Map<string, number>();
    let people = 0;
    for (const card of cards) {
      if (isGroup(card)) continue;
      people += 1;
      for (const id of Object.keys(card.addressBookIds ?? {})) books.set(id, (books.get(id) ?? 0) + 1);
      for (const word of keywordsOf(card)) categories.set(word, (categories.get(word) ?? 0) + 1);
    }
    return { books, categories, people };
  }, [cards]);
}

export function Sidebar() {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const filter = data.ui.filter.value;
  const counts = useCounts(data.cards.cards);
  const groups = groupsOf(data.cards.cards, data.locale);
  const collator = new Intl.Collator(data.locale, { sensitivity: 'base' });
  const categories = [...counts.categories.keys()].sort((a, b) => collator.compare(a, b));
  const trusted = trustedBookId(data.account);

  const show = (change: Partial<ListFilter>) => {
    data.ui.filter.value = { ...NO_FILTER, text: filter.text, ...change };
    if (change.book !== undefined || !Object.keys(change).length) void setSetting('contacts.book', change.book ?? null);
    data.ui.selection.clear();
    if (breakpoint !== 'desktop') data.ui.asideOpen.value = false;
  };
  const tool = (icon: IconName, label: string, run: () => void) => <Item icon={icon} label={label} current={false} onClick={run} />;

  return (
    <nav class="contacts-aside" aria-label={t('contacts.aside.label')}>
      {data.accounts.length > 1 ? (
        <Select
          label={t('contacts.aside.account')}
          size="sm"
          options={data.accounts.map((account) => ({ value: account.id, label: account.name }))}
          value={data.account}
          onChange={(account) => navigate(`/contacts?account=${encodeURIComponent(account)}`)}
        />
      ) : null}
      <ul class="contacts-aside-list">
        <Item icon="contact" label={t('contacts.books.all')} count={counts.people} current={!filter.book && !filter.group && !filter.category} onClick={() => show({})} />
      </ul>
      <Section title={t('contacts.aside.books')} action={<IconButton icon="plus" size="xs" variant="ghost" label={t('contacts.book.new')} onClick={() => openDialog(data.ui, { kind: 'book', bookId: null })} />}>
        {data.books.books.map((book) => {
          let hint: string | undefined;
          if (book.id === trusted) hint = t('contacts.trusted.hint');
          else if (book.isDefault) hint = t('contacts.book.defaultTag');
          return <Item key={book.id} icon={book.id === trusted ? 'shield' : 'book-open'} label={book.name} hint={hint} count={counts.books.get(book.id) ?? 0} current={filter.book === book.id && !filter.group && !filter.category} menu={bookMenu(data, book)} onClick={() => show({ book: book.id })} />;
        })}
      </Section>
      <Section title={t('contacts.aside.groups')} action={<IconButton icon="plus" size="xs" variant="ghost" label={t('contacts.group.new')} onClick={() => openDialog(data.ui, { kind: 'group', groupId: null, memberIds: [] })} />}>
        {groups.length ? (
          groups.map((group) => (
            <Item
              key={group.id}
              icon="users"
              label={cardName(group) || t('contacts.group.untitled')}
              count={membersOf(group, data.cards.byUid, data.cards.byId).length}
              current={filter.group === group.id}
              menu={groupMenu(data, group)}
              onClick={() => {
                show({ group: group.id });
                if (breakpoint === 'desktop') data.open(group.id);
              }}
            />
          ))
        ) : (
          <li class="contacts-aside-empty text-fg-muted">{t('contacts.aside.noGroups')}</li>
        )}
      </Section>
      {categories.length ? (
        <Section title={t('contacts.aside.categories')}>
          {categories.map((word) => (
            <Item key={word} icon="tag" label={word} count={counts.categories.get(word) ?? 0} current={filter.category === word} menu={categoryMenu(data, word)} onClick={() => show({ category: word })} />
          ))}
        </Section>
      ) : null}
      <Section title={t('contacts.aside.tools')}>
        {tool('upload', t('contacts.import.menu'), () => openDialog(data.ui, { kind: 'import' }))}
        {tool('download', t('contacts.export.menu'), () => openDialog(data.ui, { kind: 'export', ids: null }))}
        {tool('copy', t('contacts.duplicates.menu'), () => openDialog(data.ui, { kind: 'duplicates', ids: null }))}
        {tool('globe', t('contacts.directory.menu'), () => openDialog(data.ui, { kind: 'directory' }))}
      </Section>
    </nav>
  );
}
