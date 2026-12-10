// The sidebar's own settings. mail.sidebar (follows the person to every
// device): hidden and collapsed folders, the order of mailboxes and which
// shared ones are hidden, compact mode, a counter and an icon per folder, and
// whether unsubscribed folders show. mail.favourites: folders, tags and saved
// searches pinned at the top.
import { getSetting, setSetting } from '@shell';

/** What a folder's number counts. */
export type Counter = 'unread' | 'total' | 'none';
export const COUNTERS: readonly Counter[] = ['unread', 'total', 'none'];

export interface SidebarPrefs {
  /** Hidden folders: "account/id" (plain ids from before mailboxes were told apart). */
  readonly hidden: readonly string[];
  /** Mailboxes (accounts) in the person's order. */
  readonly order: readonly string[];
  readonly compact: boolean;
  /** Folded sections ("section:tags", "account:<id>", "tag:<path>") and folders. */
  readonly collapsed: readonly string[];
  /** Shared and group mailboxes left out of the sidebar. */
  readonly hiddenAccounts: readonly string[];
  /** "account/id" → what its number counts (default: unread, or all for Drafts). */
  readonly counters: Readonly<Record<string, Counter>>;
  /** "account/id" → an icon name. */
  readonly icons: Readonly<Record<string, string>>;
  /** Show folders the person unsubscribed from. */
  readonly showUnsubscribed: boolean;
}

const KEY = 'mail.sidebar';

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const record = <T>(value: unknown, ok: (item: unknown) => item is T): Record<string, T> =>
  value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, T] => ok(entry[1]))) : {};
const isCounter = (value: unknown): value is Counter => typeof value === 'string' && (COUNTERS as readonly string[]).includes(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

export function readSidebarPrefs(value: unknown): SidebarPrefs {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return {
    hidden: strings(raw.hidden),
    order: strings(raw.order),
    compact: raw.compact === true,
    collapsed: strings(raw.collapsed),
    hiddenAccounts: strings(raw.hiddenAccounts),
    counters: record(raw.counters, isCounter),
    icons: record(raw.icons, isText),
    showUnsubscribed: raw.showUnsubscribed === true,
  };
}

/** The sidebar settings (reads a signal: a component calling this re-renders when they change). */
export function sidebarPrefs(): SidebarPrefs {
  return readSidebarPrefs(getSetting<unknown>(KEY));
}

export function saveSidebar(patch: Partial<SidebarPrefs>): Promise<void> {
  return setSetting(KEY, { ...sidebarPrefs(), ...patch });
}

/** A folder's key in these settings: ids repeat across mailboxes. */
export const folderKey = (account: string, id: string): string => `${account}/${id}`;

export function isHidden(prefs: SidebarPrefs, account: string, id: string): boolean {
  return prefs.hidden.includes(folderKey(account, id)) || prefs.hidden.includes(id);
}

/** The list with an item in or out. */
export function toggled(list: readonly string[], item: string, on: boolean): string[] {
  const rest = list.filter((one) => one !== item);
  return on ? [...rest, item] : rest;
}

/** Mailboxes in the person's order: the ones placed first, then the rest (their own first). */
export function orderAccounts<T extends { readonly id: string; readonly isPrimary?: boolean }>(accounts: readonly T[], order: readonly string[]): T[] {
  const rank = (account: T): number => {
    const at = order.indexOf(account.id);
    if (at >= 0) return at;
    return order.length + (account.isPrimary ? 0 : 1);
  };
  return accounts
    .map((account, index) => ({ account, index }))
    .sort((a, b) => rank(a.account) - rank(b.account) || a.index - b.index)
    .map(({ account }) => account);
}

/** The ids with one moved up (-1) or down (+1). */
export function moved(ids: readonly string[], id: string, by: -1 | 1): string[] {
  const next = [...ids];
  const at = next.indexOf(id);
  const to = at + by;
  if (at < 0 || to < 0 || to >= next.length) return next;
  next.splice(at, 1);
  next.splice(to, 0, id);
  return next;
}

export interface Favourite {
  readonly kind: 'folder' | 'search' | 'tag';
  readonly account?: string;
  readonly id: string;
}

const FAVOURITES = 'mail.favourites';

const isFavouriteValue = (item: unknown): item is Favourite => {
  const fav = item as Partial<Favourite> | null;
  return (fav?.kind === 'folder' || fav?.kind === 'search' || fav?.kind === 'tag') && typeof fav.id === 'string';
};

const sameFavourite = (a: Favourite, b: Favourite): boolean => a.kind === b.kind && a.id === b.id && (a.account ?? '') === (b.account ?? '');

export function favourites(): readonly Favourite[] {
  const value = getSetting<unknown>(FAVOURITES);
  return Array.isArray(value) ? value.filter(isFavouriteValue) : [];
}

export function isFavourite(fav: Favourite, list: readonly Favourite[] = favourites()): boolean {
  return list.some((item) => sameFavourite(item, fav));
}

export function toggleFavourite(fav: Favourite): Promise<void> {
  const list = favourites();
  return setSetting(FAVOURITES, isFavourite(fav, list) ? list.filter((item) => !sameFavourite(item, fav)) : [...list, fav]);
}

/** Move a favourite up (-1) or down (+1). */
export function moveFavourite(fav: Favourite, by: -1 | 1): Promise<void> {
  const list = [...favourites()];
  const at = list.findIndex((item) => sameFavourite(item, fav));
  const to = at + by;
  const item = list[at];
  if (!item || to < 0 || to >= list.length) return Promise.resolve();
  list.splice(at, 1);
  list.splice(to, 0, item);
  return setSetting(FAVOURITES, list);
}
