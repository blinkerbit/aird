// Saved searches (smart folders): a name and a query, listed in the sidebar
// with their unread counts. Kept in the account setting mail.saved_searches,
// so they follow the person to every device.
import { getSetting, setSetting } from '@shell';
import type { SavedSearch } from '../settings/defs';
import type { SearchScope } from '../state/route';

const KEY = 'mail.saved_searches';

const isSaved = (item: unknown): item is SavedSearch => {
  const saved = item as Partial<SavedSearch> | null;
  return typeof saved?.id === 'string' && typeof saved.name === 'string' && typeof saved.query === 'string';
};

/** The saved searches (reads a signal: a component calling this re-renders when they change). */
export function savedSearches(): readonly SavedSearch[] {
  const value = getSetting<unknown>(KEY);
  return Array.isArray(value) ? value.filter(isSaved) : [];
}

function newId(list: readonly SavedSearch[]): string {
  let id = `s${Date.now().toString(36)}`;
  while (list.some((item) => item.id === id)) id = `${id}x`;
  return id;
}

/** The scope a saved search keeps: "everything" when asked; else the default (not Junk or Trash). */
export function savedScope(scope: SearchScope): SavedSearch['scope'] {
  return scope === 'everything' ? 'everything' : undefined;
}

/** Save a search; resolves with the new saved search. */
export async function saveSearch(name: string, query: string, scope: SearchScope): Promise<SavedSearch> {
  const list = savedSearches();
  const kept = savedScope(scope);
  const saved: SavedSearch = { id: newId(list), name: name.trim(), query: query.trim(), ...(kept ? { scope: kept } : {}) };
  await setSetting(KEY, [...list, saved]);
  return saved;
}

export interface SavedPatch {
  readonly name?: string;
  readonly query?: string;
  /** null goes back to the default scope (this mailbox's mail). */
  readonly scope?: NonNullable<SavedSearch['scope']> | null;
  readonly tab?: boolean;
}

/** A saved search with changes; a key given as null is taken out. */
export function patchSaved(item: SavedSearch, patch: SavedPatch): SavedSearch {
  const next: Record<string, unknown> = { ...item, ...patch };
  for (const [key, value] of Object.entries(patch)) if (value === null || value === undefined) delete next[key];
  return next as unknown as SavedSearch;
}

export async function updateSaved(id: string, patch: SavedPatch): Promise<void> {
  await setSetting(
    KEY,
    savedSearches().map((item) => (item.id === id ? patchSaved(item, patch) : item)),
  );
}

/** Delete one; resolves with a function that puts it back where it was. */
export async function deleteSaved(id: string): Promise<() => Promise<void>> {
  const before = savedSearches();
  await setSetting(
    KEY,
    before.filter((item) => item.id !== id),
  );
  return async () => {
    const now = savedSearches();
    const at = before.findIndex((item) => item.id === id);
    const item = before[at];
    if (!item || now.some((one) => one.id === id)) return;
    const next = [...now];
    next.splice(Math.min(at, next.length), 0, item);
    await setSetting(KEY, next);
  };
}

/** A saved search with the same query (and scope), if there is one. */
export function findSaved(query: string, scope: SearchScope): SavedSearch | null {
  const text = query.trim();
  const kept = savedScope(scope);
  return savedSearches().find((item) => item.query.trim() === text && item.scope === kept) ?? null;
}

/** "from:ana is:unread" → "from:ana is:unread" trimmed to a name that fits the sidebar. */
export function nameFor(query: string): string {
  const text = query.trim().replace(/\s+/g, ' ');
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
}

/** The rules page opens New rule with these conditions ("do this to mail like this from now on"). */
export function ruleUrl(query: string): string {
  return `/mail/settings/rules?new=${encodeURIComponent(query.trim())}`;
}
