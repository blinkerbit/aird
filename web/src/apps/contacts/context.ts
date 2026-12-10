// What every part of the Contacts screen shares: the account, its books and
// cards, the list's filter and selection, and which dialog is open.
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import { signal, type Signal } from '@preact/signals';
import { createSelection, type Selection } from '@kit/list';
import type { ContactsAccount } from './data/accounts';
import { defaultBook, type AddressBook, type BooksState } from './data/books';
import type { CardsState } from './data/cards';
import type { Card, CardDraft } from './model/card';
import { NO_FILTER, type ListFilter } from './model/filters';
import type { SortBy } from './model/sort';

export type DialogState =
  | { readonly kind: 'editor'; readonly cardId: string | null; readonly org?: boolean; readonly preset?: CardDraft }
  | { readonly kind: 'import' }
  | { readonly kind: 'export'; readonly ids: readonly string[] | null }
  | { readonly kind: 'duplicates'; readonly ids: readonly string[] | null }
  | { readonly kind: 'book'; readonly bookId: string | null }
  | { readonly kind: 'group'; readonly groupId: string | null; readonly memberIds: readonly string[] }
  | { readonly kind: 'directory' };

export interface ContactsUi {
  readonly filter: Signal<ListFilter>;
  readonly selection: Selection;
  readonly asideOpen: Signal<boolean>;
  readonly dialog: Signal<DialogState | null>;
}

export function createUi(book: string | null = null): ContactsUi {
  return {
    filter: signal<ListFilter>({ ...NO_FILTER, book }),
    selection: createSelection('multi'),
    asideOpen: signal(false),
    dialog: signal<DialogState | null>(null),
  };
}

export interface ContactsData {
  readonly account: string;
  readonly accounts: readonly ContactsAccount[];
  /** Mail and calendar accounts for activity, when the session has them. */
  readonly mailAccount: string | null;
  readonly calendarAccount: string | null;
  readonly books: BooksState;
  readonly cards: CardsState;
  readonly sortBy: SortBy;
  readonly locale: string;
  /** Address at which Aird's users get mail ("example.com"), for the directory. */
  readonly domain: string | null;
  readonly ui: ContactsUi;
  /** Open a card (or close it with null); `replace` swaps the history entry (a saved card's real id). */
  readonly open: (id: string | null, replace?: boolean) => void;
}

export function openDialog(ui: ContactsUi, state: DialogState | null): void {
  ui.dialog.value = state;
}

export const ContactsContext = createContext<ContactsData | null>(null);

export function useContacts(): ContactsData {
  const data = useContext(ContactsContext);
  if (!data) throw new Error('Contacts parts must be inside the Contacts screen.');
  return data;
}

/** The books a card can be written to. */
export function writableBooks(books: readonly AddressBook[]): AddressBook[] {
  return books.filter((book) => book.myRights?.mayWrite !== false);
}

/**
 * Where new cards go: the book picked, else the book shown if it can be written
 * to, else the default one. Worked out on each render, since the books may load
 * after a dialog opens.
 */
export function targetBook(data: ContactsData, picked = ''): string {
  if (picked) return picked;
  const shown = data.ui.filter.value.book;
  if (shown && writableBooks(data.books.books).some((book) => book.id === shown)) return shown;
  return defaultBook(data.books.books)?.id ?? '';
}

/** Groups (cards of kind 'group'), sorted by name. */
export function groupsOf(cards: readonly Card[], locale: string): Card[] {
  const compare = new Intl.Collator(locale, { sensitivity: 'base' });
  return cards.filter((card) => card.kind === 'group').sort((a, b) => compare.compare(a.name?.full ?? '', b.name?.full ?? ''));
}
