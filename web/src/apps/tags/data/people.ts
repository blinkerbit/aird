// People on a tag: Aird accounts, found by name (the same search the old Tags page used).
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

export function personHit(username: string, name = ''): SearchHit {
  return {
    ref: { kind: 'person', id: username },
    title: name || username,
    icon: 'user',
    ...(name && name !== username ? { subtitle: username } : {}),
  };
}

/** Aird accounts matching the typed text, without the ones in `skip` (compared ignoring case). */
export function accountsProvider(skip: () => readonly string[]): SearchProvider {
  return {
    id: 'tags.people',
    section: 'tags',
    label: 'tags.people.search',
    async search(_query, text, { limit, signal }) {
      const wanted = text.trim();
      if (!wanted) return [];
      const reply = await getEngine().http.get<unknown>('/api/users/search', { query: { q: wanted }, signal });
      const users = isRaw(reply) && Array.isArray(reply['users']) ? reply['users'].filter(isRaw) : [];
      const left = new Set(skip().map((name) => name.toLowerCase()));
      return users
        .map((user) => ({ username: typeof user['username'] === 'string' ? user['username'] : '', name: typeof user['display_name'] === 'string' ? user['display_name'] : '' }))
        .filter((user) => user.username && !left.has(user.username.toLowerCase()))
        .slice(0, limit)
        .map((user) => personHit(user.username, user.name));
    },
  };
}
