// Searches run lately, newest first, kept on this device (mail.recent_searches)
// for the search box to offer again.
import { getSetting, setSetting } from '@shell';

const KEY = 'mail.recent_searches';
/** How many are kept. */
export const RECENT_LIMIT = 12;

/** The recent searches (reads a signal: a component calling this re-renders when they change). */
export function recentSearches(): readonly string[] {
  const value = getSetting<readonly string[] | null>(KEY);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '') : [];
}

/** Put a search first (once), dropping the oldest past the limit. */
export function withRecent(list: readonly string[], text: string): string[] {
  const value = text.trim().replace(/\s+/g, ' ');
  if (!value) return [...list];
  return [value, ...list.filter((item) => item !== value)].slice(0, RECENT_LIMIT);
}

export function rememberSearch(text: string): void {
  const next = withRecent(recentSearches(), text);
  if (next.join('\n') !== recentSearches().join('\n')) void setSetting(KEY, next);
}

export function forgetSearch(text: string): void {
  void setSetting(
    KEY,
    recentSearches().filter((item) => item !== text),
  );
}

export function clearRecentSearches(): void {
  void setSetting(KEY, []);
}
