// People a share can name: Aird accounts only (they sign in to open it), found
// by /api/users/search, which wants two letters or more.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';

export const MIN_SEARCH = 2;

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A picker entry for an Aird username, with a display name when known. */
export function personHit(username: string, name = ''): SearchHit {
  return {
    ref: { kind: 'person', id: username, title: name || username },
    title: name || username,
    ...(name && name !== username ? { subtitle: username } : {}),
    icon: 'user',
    person: { username, avatarUrl: `/api/avatar/${encodeURIComponent(username)}`, ...(name ? { name } : {}) },
  };
}

export const usernamesOf = (hits: readonly SearchHit[]): string[] => [...new Set(hits.map((hit) => hit.person?.username ?? hit.ref.id).filter(Boolean))];

export const accountSearch: SearchProvider = {
  id: 'share.accounts',
  section: 'share',
  label: 'share.people.search',
  async search(_query, text, { limit, signal }) {
    const q = text.trim();
    if (q.length < MIN_SEARCH) return [];
    const reply = await getEngine().http.get<unknown>('/api/users/search', { query: { q }, signal });
    const users = isRaw(reply) && Array.isArray(reply['users']) ? (reply['users'] as unknown[]).filter(isRaw) : [];
    return users
      .filter((user) => typeof user['username'] === 'string' && user['username'] !== '')
      .slice(0, limit)
      .map((user) => personHit(String(user['username']), typeof user['display_name'] === 'string' ? user['display_name'].trim() : ''));
  },
};
