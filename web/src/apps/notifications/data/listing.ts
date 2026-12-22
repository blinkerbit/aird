// What a list shows: the items loaded so far, the cursor for older ones, and
// how a fresh first page (after a live update) folds into it.
import type { NotificationItem, NotificationPage } from './api';

export interface Listing {
  readonly status: 'loading' | 'ready' | 'error';
  readonly items: readonly NotificationItem[];
  readonly next: string | null;
  /** Older pages were added after the first one. */
  readonly extended: boolean;
}

export const LOADING: Listing = { status: 'loading', items: [], next: null, extended: false };

export function firstPage(page: NotificationPage): Listing {
  return { status: 'ready', items: page.items, next: page.next, extended: false };
}

/** Older items after what is shown (without repeats: an item may have moved meanwhile). */
export function appendOlder(listing: Listing, page: NotificationPage): Listing {
  const seen = new Set(listing.items.map((item) => item.id));
  return { ...listing, status: 'ready', items: [...listing.items, ...page.items.filter((item) => !seen.has(item.id))], next: page.next, extended: true };
}

/**
 * A fresh first page in place of the old one. Older pages already loaded stay
 * below it (minus items that moved up or went away), so a live update never
 * drops what you scrolled to.
 */
export function mergeFresh(listing: Listing, page: NotificationPage): Listing {
  const last = page.items.at(-1);
  if (!listing.extended || !page.next || !last) return firstPage(page);
  const fresh = new Set(page.items.map((item) => item.id));
  const older = listing.items.filter((item) => !fresh.has(item.id) && item.updatedAt <= last.updatedAt);
  return { status: 'ready', items: [...page.items, ...older], next: listing.next, extended: true };
}

/** Items marked read at `at` (those that were unread). */
export function withRead(listing: Listing, ids: ReadonlySet<string> | 'all', at: number): Listing {
  return {
    ...listing,
    items: listing.items.map((item) => (item.readAt === null && (ids === 'all' || ids.has(item.id)) ? { ...item, readAt: at } : item)),
  };
}

/** Undo withRead() after the server said no. */
export function withoutRead(listing: Listing, at: number): Listing {
  return { ...listing, items: listing.items.map((item) => (item.readAt === at ? { ...item, readAt: null } : item)) };
}
