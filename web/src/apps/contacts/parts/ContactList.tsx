// The list: search, filters, A–Z letters and every contact in name order.
import { useEffect, useRef } from 'preact/hooks';
import { setSelection } from '@actions';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { RowCheck, VirtualList, type RowState } from '@kit/list';
import { MenuButton, useContextMenu, type MenuEntry } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { setSetting, t } from '@shell';
import { openDialog, useContacts, type ContactsData } from '../context';
import { countText, monthName } from '../format';
import { cardName, cardRef, primaryEmail, primaryPhone, type Card } from '../model/card';
import { facetCount, facetsOf, NO_FILTER, workLine, type Facet, type HasField, type ListFilter } from '../model/filters';
import { letterGroups, type LetterGroup, type Sorted } from '../model/sort';
import { cardMenu } from '../ops';
import { useVisible } from '../visible';
import { BulkBar } from './BulkBar';
import { CardAvatar } from './CardAvatar';

export const ROW_HEIGHT = 60;

function setFilter(data: ContactsData, change: Partial<ListFilter>): void {
  data.ui.filter.value = { ...data.ui.filter.value, ...change };
}

function ContactRow({ entry, state, letter, open }: Readonly<{ entry: Sorted<Card>; state: RowState; letter: string; open: boolean }>) {
  const card = entry.item;
  const second = workLine(card) || primaryEmail(card) || primaryPhone(card);
  return (
    <div class="contacts-row" data-open={open ? '' : undefined}>
      <span class="contacts-row-letter" aria-hidden="true">
        {letter}
      </span>
      <RowCheck checked={state.selected} onToggle={state.toggle} />
      <CardAvatar card={card} size={36} />
      <span class="contacts-row-text">
        <span class="contacts-row-name">{cardName(card) || t('contacts.list.noName')}</span>
        {second ? <span class="contacts-row-sub text-fg-muted">{second}</span> : null}
      </span>
      {card.id.startsWith('#') ? <Icon name="clock" size={14} label={t('contacts.list.saving')} class="text-fg-muted" /> : null}
    </div>
  );
}

function LetterBar({ groups, onJump }: Readonly<{ groups: readonly LetterGroup[]; onJump: (group: LetterGroup) => void }>) {
  if (groups.length < 2) return null;
  return (
    <nav class="contacts-letters" aria-label={t('contacts.list.letters')}>
      {groups.map((group) => (
        <button key={group.letter} type="button" class="contacts-letter" aria-label={t('contacts.list.jumpTo', { letter: group.letter })} onClick={() => onJump(group)}>
          {group.letter}
        </button>
      ))}
    </nav>
  );
}

function facetItems(facets: readonly Facet[], current: string | null, choose: (value: string | null) => void, label?: (value: string) => string): MenuEntry[] {
  return facets.slice(0, 40).map((facet) => ({
    id: facet.value,
    label: label ? label(facet.value) : facet.value,
    hint: String(facet.count),
    checked: current === facet.value,
    run: () => choose(current === facet.value ? null : facet.value),
  }));
}

function hasItem(data: ContactsData, field: HasField, label: string): MenuEntry {
  const has = data.ui.filter.value.has;
  const on = has.includes(field);
  return { id: `has-${field}`, label, checked: on, run: () => setFilter(data, { has: on ? has.filter((item) => item !== field) : [...has, field] }) };
}

function filterEntries(data: ContactsData): MenuEntry[] {
  const filter = data.ui.filter.value;
  const facets = facetsOf(data.cards.cards, data.locale);
  const submenu = (id: string, label: string, icon: string, items: MenuEntry[]): MenuEntry => ({ id, label, icon, items, disabled: !items.length });
  return [
    submenu('company', t('contacts.filter.company'), 'building', facetItems(facets.companies, filter.company, (company) => setFilter(data, { company }))),
    submenu('title', t('contacts.filter.title'), 'contact', facetItems(facets.titles, filter.title, (title) => setFilter(data, { title }))),
    submenu('location', t('contacts.filter.location'), 'map-pin', facetItems(facets.locations, filter.location, (location) => setFilter(data, { location }))),
    submenu('domain', t('contacts.filter.domain'), 'at-sign', facetItems(facets.domains, filter.domain, (domain) => setFilter(data, { domain }))),
    submenu(
      'birthday',
      t('contacts.filter.birthday'),
      'calendar',
      facetItems(
        facets.months,
        filter.birthdayMonth === null ? null : String(filter.birthdayMonth),
        (month) => setFilter(data, { birthdayMonth: month === null ? null : Number(month) }),
        (month) => monthName(Number(month), data.locale),
      ),
    ),
    { kind: 'separator' },
    hasItem(data, 'email', t('contacts.filter.hasEmail')),
    hasItem(data, 'phone', t('contacts.filter.hasPhone')),
    hasItem(data, 'photo', t('contacts.filter.hasPhoto')),
    { kind: 'separator' },
    { id: 'clear', label: t('contacts.filter.clear'), icon: 'x', disabled: facetCount(filter) === 0, run: () => setFilter(data, clearedFacets()) },
  ];
}

function clearedFacets(): Partial<ListFilter> {
  const { company, title, location, domain, birthdayMonth, has } = NO_FILTER;
  return { company, title, location, domain, birthdayMonth, has };
}

function FilterChips() {
  const data = useContacts();
  const filter = data.ui.filter.value;
  const chips: { key: string; label: string; clear: Partial<ListFilter> }[] = [];
  if (filter.company !== null) chips.push({ key: 'company', label: t('contacts.filter.companyIs', { value: filter.company }), clear: { company: null } });
  if (filter.title !== null) chips.push({ key: 'title', label: t('contacts.filter.titleIs', { value: filter.title }), clear: { title: null } });
  if (filter.location !== null) chips.push({ key: 'location', label: t('contacts.filter.locationIs', { value: filter.location }), clear: { location: null } });
  if (filter.domain !== null) chips.push({ key: 'domain', label: t('contacts.filter.domainIs', { value: filter.domain }), clear: { domain: null } });
  if (filter.birthdayMonth !== null) chips.push({ key: 'month', label: t('contacts.filter.birthdayIn', { month: monthName(filter.birthdayMonth, data.locale) }), clear: { birthdayMonth: null } });
  for (const field of filter.has) chips.push({ key: `has-${field}`, label: t(`contacts.filter.has.${field}`), clear: { has: filter.has.filter((item) => item !== field) } });
  if (!chips.length) return null;
  return (
    <div class="contacts-chips" role="group" aria-label={t('contacts.filter.active')}>
      {chips.map((chip) => (
        <Chip key={chip.key} label={chip.label} size="sm" selected onRemove={() => setFilter(data, chip.clear)} />
      ))}
    </div>
  );
}

function moreEntries(data: ContactsData, visible: readonly Sorted<Card>[]): MenuEntry[] {
  return [
    { id: 'new-org', label: t('contacts.new.org'), icon: 'building', run: () => openDialog(data.ui, { kind: 'editor', cardId: null, org: true }) },
    { id: 'new-group', label: t('contacts.group.newEllipsis'), icon: 'users', run: () => openDialog(data.ui, { kind: 'group', groupId: null, memberIds: [] }) },
    { kind: 'separator' },
    { id: 'import', label: t('contacts.import.menu'), icon: 'upload', run: () => openDialog(data.ui, { kind: 'import' }) },
    { id: 'export', label: t('contacts.export.menu'), icon: 'download', run: () => openDialog(data.ui, { kind: 'export', ids: null }) },
    { id: 'duplicates', label: t('contacts.duplicates.menu'), icon: 'copy', run: () => openDialog(data.ui, { kind: 'duplicates', ids: null }) },
    { id: 'directory', label: t('contacts.directory.menu'), icon: 'globe', run: () => openDialog(data.ui, { kind: 'directory' }) },
    { kind: 'separator' },
    { id: 'sort-first', label: t('contacts.sort.first'), checked: data.sortBy === 'first', run: () => setSetting('contacts.sort', 'first') },
    { id: 'sort-last', label: t('contacts.sort.last'), checked: data.sortBy === 'last', run: () => setSetting('contacts.sort', 'last') },
    { kind: 'separator' },
    { id: 'select-all', label: t('contacts.list.selectAll'), icon: 'list-checks', disabled: !visible.length, run: () => data.ui.selection.selectAll(visible.map((entry) => entry.item.id)) },
  ];
}

function viewTitle(data: ContactsData): string {
  const filter = data.ui.filter.value;
  if (filter.group) return cardName(data.cards.byId.get(filter.group) ?? { name: { full: '' } }) || t('contacts.group.untitled');
  if (filter.category) return filter.category;
  if (filter.book) return data.books.books.find((book) => book.id === filter.book)?.name ?? t('contacts.books.all');
  return t('contacts.books.all');
}

function ListToolbar({ visible, searchRef }: Readonly<{ visible: readonly Sorted<Card>[]; searchRef: { current: HTMLInputElement | null } }>) {
  const data = useContacts();
  const breakpoint = useBreakpoint();
  const filter = data.ui.filter.value;
  const active = facetCount(filter);
  return (
    <div class="contacts-toolbar">
      <div class="contacts-toolbar-row">
        {breakpoint === 'desktop' ? null : (
          <IconButton
            icon="panel-left"
            label={t('contacts.aside.open')}
            variant="ghost"
            onClick={() => {
              data.ui.asideOpen.value = true;
            }}
          />
        )}
        <SearchField
          label={t('contacts.search.label')}
          hideLabel
          placeholder={t('contacts.search.placeholder')}
          value={filter.text}
          onValue={(text) => setFilter(data, { text })}
          ref={searchRef}
          class="contacts-search"
        />
        <MenuButton entries={filterEntries(data)} label={active ? t('contacts.filter.labelCount', { count: active }) : t('contacts.filter.label')} icon="filter" variant={active ? 'soft' : 'ghost'} />
        <Button
          variant="primary"
          icon="user-plus"
          class="contacts-new"
          aria-label={t('contacts.new.contact')}
          onClick={() => openDialog(data.ui, { kind: 'editor', cardId: null })}
        >
          <span class="contacts-new-text">{t('contacts.new.short')}</span>
        </Button>
        <MenuButton entries={moreEntries(data, visible)} label={t('contacts.list.more')} icon="more-vertical" variant="ghost" />
      </div>
      <div class="contacts-heading">
        <h2 class="contacts-heading-title">{viewTitle(data)}</h2>
        {filter.group ? <IconButton icon="info" size="xs" variant="ghost" label={t('contacts.group.details')} onClick={() => data.open(filter.group)} /> : null}
        <span class="contacts-heading-count text-fg-muted" aria-live="polite">
          {countText(visible.length, 'contacts.list.countOne', 'contacts.list.countMany')}
        </span>
      </div>
      <FilterChips />
    </div>
  );
}

function isFiltered(filter: ListFilter): boolean {
  return filter.text.trim() !== '' || facetCount(filter) > 0 || filter.group !== null || filter.category !== null;
}

function ListEmpty() {
  const data = useContacts();
  const filter = data.ui.filter.value;
  if (isFiltered(filter)) {
    return (
      <EmptyState
        icon="search"
        title={t('contacts.list.noMatches')}
        body={t('contacts.list.noMatchesBody')}
        action={
          <Button
            variant="secondary"
            onClick={() => {
              data.ui.filter.value = { ...NO_FILTER, book: data.ui.filter.value.book };
            }}
          >
            {t('contacts.filter.clearAll')}
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      icon="contact"
      title={filter.book && data.cards.cards.length ? t('contacts.list.emptyBook') : t('contacts.list.empty')}
      body={t('contacts.list.emptyBody')}
      action={
        <div class="flex flex-wrap justify-center gap-2">
          <Button
            variant="primary"
            icon="user-plus"
            onClick={() => openDialog(data.ui, { kind: 'editor', cardId: null })}
          >
            {t('contacts.new.contact')}
          </Button>
          <Button
            variant="secondary"
            icon="upload"
            onClick={() => openDialog(data.ui, { kind: 'import' })}
          >
            {t('contacts.import.menu')}
          </Button>
        </div>
      }
    />
  );
}

/** What actions act on: the ticked cards, else the open one. */
function useActionSelection(data: ContactsData, openId: string | null): void {
  const selected = data.ui.selection.selected.value;
  const key = [...selected].join(' ');
  useEffect(() => {
    const ids = selected.size ? [...selected] : [openId].filter((id): id is string => id !== null);
    const refs = ids.map((id) => data.cards.byId.get(id)).filter((card): card is Card => card !== undefined).map((card) => cardRef(card, data.account));
    setSelection(refs);
  }, [key, openId, data.cards.byId, data.account]);
  useEffect(() => () => setSelection([]), []);
}

export function ContactList({ openId, searchRef }: Readonly<{ openId: string | null; searchRef: { current: HTMLInputElement | null } }>) {
  const data = useContacts();
  const visible = useVisible();
  const groups = letterGroups(visible);
  const body = useRef<HTMLDivElement>(null);
  const menu = useContextMenu();
  useActionSelection(data, openId);

  const jump = (group: LetterGroup) => {
    const list = body.current?.querySelector<HTMLElement>('.kit-list');
    if (list) {
      list.scrollTop = group.start * ROW_HEIGHT;
      list.focus();
    }
    const key = visible[group.start]?.item.id;
    if (key) data.ui.selection.setActive(key);
  };

  const showMenu = (card: Card, at: { x: number; y: number } | HTMLElement) => {
    const selected = data.ui.selection.selected.value;
    const cards = selected.has(card.id) && selected.size > 1 ? visible.filter((entry) => selected.has(entry.item.id)).map((entry) => entry.item) : [card];
    const entries = cardMenu(data, cards, { open: true });
    const label = t('contacts.menu.label', { name: cardName(card) });
    if (at instanceof HTMLElement) menu.openFrom(at, entries, label);
    else menu.openAt(at, entries, label);
  };

  let content;
  if (data.cards.status === 'error' && !data.cards.cards.length) {
    content = <ErrorState title={t('contacts.error.load')} body={data.cards.error?.message} onRetry={() => data.cards.refresh()} />;
  } else if (data.cards.status === 'loading' && !data.cards.cards.length) {
    content = (
      <div class="contacts-skeleton" aria-busy="true" aria-label={t('contacts.list.loading')}>
        <Skeleton lines={8} avatar />
      </div>
    );
  } else {
    content = (
      <VirtualList
        items={visible}
        getKey={(entry) => entry.item.id}
        estimateSize={ROW_HEIGHT}
        label={t('contacts.list.label')}
        selection={data.ui.selection}
        openOnClick
        onOpen={(entry) => data.open(entry.item.id)}
        onContextMenu={(entry, at) => showMenu(entry.item, at)}
        empty={<ListEmpty />}
        class="contacts-virtual"
        render={(entry, state) => <ContactRow entry={entry} state={state} open={entry.item.id === openId} letter={state.index === 0 || visible[state.index - 1]?.letter !== entry.letter ? entry.letter : ''} />}
      />
    );
  }

  return (
    <div class="contacts-list">
      {data.ui.selection.count.value > 0 ? <BulkBar visible={visible} /> : <ListToolbar visible={visible} searchRef={searchRef} />}
      <div class="contacts-list-body" ref={body}>
        {content}
        <LetterBar groups={groups} onJump={jump} />
      </div>
      {menu.element}
    </div>
  );
}
