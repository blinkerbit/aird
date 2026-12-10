// What the buttons, menus and actions do: each change shows at once, says
// what happened, and offers Undo where it can be undone.
import { promptDialog } from '@kit/dialog';
import type { MenuEntry } from '@kit/menu';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { ContactsData } from './context';
import { groupsOf, openDialog } from './context';
import { canWrite } from './data/books';
import { createGroup, deleteCards, moveCards, setCategory, setMembers } from './data/changes';
import { countText } from './format';
import { cardName, emailsOf, isGroup, keywordsOf, primaryEmail, type Card } from './model/card';
import { facetsOf } from './model/filters';
import { cardsToVcf } from './model/vcard';

/** Write a new mail to these people (the group's members for a group). */
export function composeTo(addresses: readonly string[]): void {
  const unique = [...new Set(addresses.map((address) => address.trim()).filter(Boolean))];
  if (!unique.length) return;
  navigate(`/mail?compose=1&to=${encodeURIComponent(unique.join(','))}`);
}

export function emailCards(cards: readonly Card[]): number {
  const addresses = cards.map(primaryEmail).filter(Boolean);
  composeTo(addresses);
  return addresses.length;
}

function failed(): void {
  toast({ message: t('contacts.error.save'), tone: 'error' });
}

async function settle(done: Promise<unknown> | undefined): Promise<boolean> {
  try {
    await done;
    return true;
  } catch {
    failed();
    return false;
  }
}

export async function deleteWithUndo(data: ContactsData, cards: readonly Card[]): Promise<void> {
  if (!cards.length) return;
  const label = countText(cards.length, 'contacts.toast.deletedOne', 'contacts.toast.deletedMany');
  const result = deleteCards(data.account, cards, label);
  data.ui.selection.clear();
  toast({
    message: label,
    undo: async () => {
      await result.undo();
    },
  });
  await settle(result.handle.queued);
}

export async function moveToBook(data: ContactsData, cards: readonly Card[], book: string): Promise<void> {
  const name = data.books.books.find((item) => item.id === book)?.name ?? '';
  const handle = moveCards(data.account, cards, book, t('contacts.toast.moved', { book: name }));
  if (!handle) return;
  toast({ message: t('contacts.toast.moved', { book: name }), undo: () => handle.undo() });
  await settle(handle.queued);
}

export async function toggleCategory(data: ContactsData, cards: readonly Card[], word: string, on: boolean): Promise<void> {
  const label = on ? t('contacts.toast.categoryAdded', { name: word }) : t('contacts.toast.categoryRemoved', { name: word });
  const handle = setCategory(data.account, cards, word, on, label);
  if (!handle) return;
  toast({ message: label, undo: () => handle.undo() });
  await settle(handle.queued);
}

export async function addToGroup(data: ContactsData, group: Card, cards: readonly Card[]): Promise<void> {
  const label = t('contacts.toast.addedToGroup', { group: cardName(group) });
  const handle = setMembers(data.account, group, cards, true, label);
  if (!handle) return;
  toast({ message: label, undo: () => handle.undo() });
  await settle(handle.queued);
}

export async function removeFromGroup(data: ContactsData, group: Card, cards: readonly Card[]): Promise<void> {
  const label = t('contacts.toast.removedFromGroup', { group: cardName(group) });
  const handle = setMembers(data.account, group, cards, false, label);
  if (!handle) return;
  toast({ message: label, undo: () => handle.undo() });
  await settle(handle.queued);
}

export async function newGroup(data: ContactsData, name: string, book: string, members: readonly Card[]): Promise<string | null> {
  const created = createGroup(data.account, book, name, members, t('contacts.toast.groupCreated', { group: name }));
  try {
    await created.handle.queued;
    toast({ message: t('contacts.toast.groupCreated', { group: name }), tone: 'success' });
    return created.pendingId;
  } catch {
    failed();
    return null;
  }
}

/** Save text as a file the browser downloads. */
export function saveFile(text: string, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function exportVcard(cards: readonly Card[], name: string): void {
  saveFile(cardsToVcf(cards), `${name || 'contacts'}.vcf`, 'text/vcard;charset=utf-8');
}

function groupEntries(data: ContactsData, cards: readonly Card[]): MenuEntry[] {
  const groups = groupsOf(data.cards.cards, data.locale);
  const keys = new Set(cards.map((card) => card.uid ?? card.id));
  const entries: MenuEntry[] = groups.map((group) => {
    const inIt = [...keys].every((key) => group.members?.[key] === true);
    return {
      id: `group-${group.id}`,
      label: cardName(group),
      checked: inIt,
      run: () => (inIt ? removeFromGroup(data, group, cards) : addToGroup(data, group, cards)),
    };
  });
  if (entries.length) entries.push({ kind: 'separator' });
  entries.push({
    id: 'group-new',
    label: t('contacts.group.newEllipsis'),
    icon: 'plus',
    run: () => openDialog(data.ui, { kind: 'group', groupId: null, memberIds: cards.map((card) => card.id) }),
  });
  return entries;
}

function categoryEntries(data: ContactsData, cards: readonly Card[]): MenuEntry[] {
  const words = facetsOf(data.cards.cards, data.locale).categories.map((facet) => facet.value);
  const entries: MenuEntry[] = words.map((word) => {
    const on = cards.every((card) => keywordsOf(card).includes(word));
    return { id: `category-${word}`, label: word, checked: on, run: () => toggleCategory(data, cards, word, !on) };
  });
  if (entries.length) entries.push({ kind: 'separator' });
  entries.push({ id: 'category-new', label: t('contacts.category.newEllipsis'), icon: 'plus', run: () => newCategory(data, cards) });
  return entries;
}

async function newCategory(data: ContactsData, cards: readonly Card[]): Promise<void> {
  const name = await promptDialog({
    title: t('contacts.category.newTitle'),
    label: t('contacts.category.name'),
    confirmLabel: t('contacts.category.add'),
    validate: (text) => (text.trim() ? null : t('contacts.category.nameNeeded')),
  });
  if (name?.trim()) await toggleCategory(data, cards, name.trim(), true);
}

function bookEntries(data: ContactsData, cards: readonly Card[]): MenuEntry[] {
  return data.books.books
    .filter((book) => canWrite(book))
    .map((book) => ({
      id: `book-${book.id}`,
      label: book.name,
      checked: cards.every((card) => card.addressBookIds?.[book.id] === true),
      run: () => moveToBook(data, cards, book.id),
    }));
}

/** The menu for one or more cards: list rows, the detail page and the selection bar. */
export function cardMenu(data: ContactsData, cards: readonly Card[], options: { readonly open?: boolean } = {}): MenuEntry[] {
  const people = cards.filter((card) => !isGroup(card));
  const single = cards.length === 1 ? cards[0] : undefined;
  const entries: MenuEntry[] = [];
  if (options.open && single) entries.push({ id: 'open', label: t('contacts.menu.open'), icon: 'eye', run: () => data.open(single.id) });
  if (single && !isGroup(single)) entries.push({ id: 'edit', label: t('contacts.menu.edit'), icon: 'pencil', shortcut: 'E', run: () => openDialog(data.ui, { kind: 'editor', cardId: single.id }) });
  if (people.some((card) => emailsOf(card).length)) entries.push({ id: 'email', label: t('contacts.menu.email'), icon: 'mail', run: () => emailCards(people) });
  if (people.length) {
    entries.push({ id: 'groups', label: t('contacts.menu.groups'), icon: 'users', items: groupEntries(data, people) });
    entries.push({ id: 'categories', label: t('contacts.menu.categories'), icon: 'tag', items: categoryEntries(data, people) });
  }
  const books = bookEntries(data, cards);
  if (books.length > 1) entries.push({ id: 'move', label: t('contacts.menu.move'), icon: 'folder', items: books });
  entries.push({ id: 'export', label: t('contacts.menu.export'), icon: 'download', run: () => exportVcard(cards, single ? cardName(single) : 'contacts') });
  if (people.length > 1) entries.push({ id: 'merge', label: t('contacts.menu.merge'), icon: 'users', run: () => openDialog(data.ui, { kind: 'duplicates', ids: people.map((card) => card.id) }) });
  entries.push({ kind: 'separator' }, { id: 'delete', label: t('contacts.menu.delete'), icon: 'trash', danger: true, run: () => deleteWithUndo(data, cards) });
  return entries;
}
