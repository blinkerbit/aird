// Address books, from the engine's whole-type list (AddressBook/get ids:null:
// the gateway has no AddressBook/query), kept current by the engine.
import { useLayoutEffect, useMemo } from 'preact/hooks';
import { getEngine, type ChangeHandle, type DataRecord, type EngineErrorInfo, type Where } from '@engine';
import { BOOK_TYPE } from '../model/card';

export interface Rights {
  readonly mayRead?: boolean;
  readonly mayWrite?: boolean;
  readonly mayDelete?: boolean;
  readonly mayShare?: boolean;
  readonly maySetMetadata?: boolean;
}

export interface AddressBook {
  readonly id: string;
  readonly name: string;
  readonly description?: string | null;
  readonly sortOrder?: number;
  readonly isDefault?: boolean;
  readonly isSubscribed?: boolean;
  readonly shareWith?: Readonly<Record<string, Rights>> | null;
  readonly myRights?: Rights;
}

export interface BooksState {
  readonly books: readonly AddressBook[];
  readonly status: 'loading' | 'ready' | 'error';
  readonly error: EngineErrorInfo | null;
  /** List again (after a change made elsewhere). */
  readonly refresh: () => Promise<void>;
}

export function bookWhere(account: string): Where {
  return { source: 'jmap', account, type: BOOK_TYPE };
}

export function sortBooks(books: readonly AddressBook[]): AddressBook[] {
  return [...books].sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name));
}

/** The book new contacts go to: the default one, else the first we may write to. */
export function defaultBook(books: readonly AddressBook[]): AddressBook | null {
  return books.find((book) => book.isDefault && book.myRights?.mayWrite !== false) ?? books.find((book) => book.myRights?.mayWrite !== false) ?? null;
}

export function canWrite(book: AddressBook | undefined): boolean {
  return book?.myRights?.mayWrite !== false;
}

async function listBooks(account: string): Promise<AddressBook[]> {
  const [result] = await getEngine().jmap([['AddressBook/get', { accountId: account, ids: null }]]);
  return ((result?.list as AddressBook[] | undefined) ?? []).filter((book) => typeof book.id === 'string');
}

/** The default book's id, asking the server (for a save made before the list loaded). */
export async function fetchDefaultBook(account: string): Promise<string | null> {
  return defaultBook(sortBooks(await listBooks(account)))?.id ?? null;
}

export function useAddressBooks(account: string | null): BooksState {
  const engine = getEngine();
  const live = useMemo(() => (account ? engine.query({ ...bookWhere(account), pageSize: 200 }) : null), [engine, account]);
  useLayoutEffect(() => () => live?.close(), [live]);
  const view = live?.view.value ?? null;
  const listed: AddressBook[] = [];
  for (const id of view?.ids ?? []) {
    const book = id && account ? engine.record<DataRecord & AddressBook>(bookWhere(account), id).value : null;
    if (book) listed.push(book);
  }
  const key = JSON.stringify(listed);
  const books = useMemo(() => sortBooks(listed), [key]);
  return {
    books,
    status: view?.status ?? 'loading',
    error: view?.error ?? null,
    refresh: () => {
      live?.refresh();
      return Promise.resolve();
    },
  };
}

// ── Changes ────────────────────────────────────────────────────────────────

function bookChange(account: string, spec: { create?: Record<string, Record<string, unknown>>; update?: Record<string, Record<string, unknown>>; destroy?: string[]; args?: Record<string, unknown> }, label: string): ChangeHandle {
  return getEngine().change({ ...bookWhere(account), ...spec, label });
}

/** Create a book; resolves with its id once the server has it. */
export async function createBook(account: string, name: string, label: string): Promise<string | null> {
  const handle = bookChange(account, { create: { book: { name } } }, label);
  const outcome = await handle.done;
  return outcome.created.book ?? null;
}

export async function renameBook(account: string, id: string, name: string, label: string): Promise<void> {
  await bookChange(account, { update: { [id]: { name } } }, label).done;
}

export async function setDefaultBook(account: string, id: string): Promise<void> {
  await getEngine().jmap([['AddressBook/set', { accountId: account, onSuccessSetIsDefault: id }]]);
}

/** Delete a book and every card in it (Stalwart refuses to delete a book that still has cards otherwise). */
export async function deleteBook(account: string, id: string, label: string): Promise<void> {
  await bookChange(account, { destroy: [id], args: { onDestroyRemoveContents: true } }, label).done;
}

export type ShareLevel = 'read' | 'write' | 'manage';

export const SHARE_RIGHTS: Readonly<Record<ShareLevel, Rights>> = {
  read: { mayRead: true, mayWrite: false, mayDelete: false, mayShare: false },
  write: { mayRead: true, mayWrite: true, mayDelete: true, mayShare: false },
  manage: { mayRead: true, mayWrite: true, mayDelete: true, mayShare: true },
};

export function shareLevel(rights: Rights): ShareLevel {
  if (rights.mayShare) return 'manage';
  return rights.mayWrite ? 'write' : 'read';
}

/** Share with someone (by principal id), change their level, or stop sharing (null). */
export async function shareBook(account: string, id: string, principal: string, level: ShareLevel | null, label: string): Promise<void> {
  const path = `shareWith/${principal.replaceAll('~', '~0').replaceAll('/', '~1')}`;
  await bookChange(account, { update: { [id]: { [path]: level ? SHARE_RIGHTS[level] : null } } }, label).done;
}

export interface Principal {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
}

/** Names for principal ids a book is shared with (ids Stalwart won't show stay unnamed). */
export async function principalNames(account: string, ids: readonly string[]): Promise<Map<string, Principal>> {
  if (!ids.length) return new Map();
  const [result] = await getEngine().jmap([['Principal/get', { accountId: account, ids: [...ids], properties: ['id', 'name', 'email', 'description'] }]]);
  const list = (result?.list as { id: string; name?: string; email?: string | null; description?: string | null }[] | undefined) ?? [];
  return new Map(list.map((item) => [item.id, { id: item.id, name: item.description || item.name || item.id, email: item.email ?? null }]));
}

/**
 * The principal for an address, through Principal/query. Stalwart turns
 * directory queries off by default; then this throws a 'forbidden' error.
 */
export async function findPrincipal(account: string, email: string): Promise<Principal | null> {
  const engine = getEngine();
  const [query] = await engine.jmap([['Principal/query', { accountId: account, filter: { email }, limit: 1 }]]);
  const id = (query?.ids as string[] | undefined)?.[0];
  if (!id) return null;
  return (await principalNames(account, [id])).get(id) ?? { id, name: email, email };
}

