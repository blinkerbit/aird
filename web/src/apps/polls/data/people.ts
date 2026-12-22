// People a private poll is shared with: Aird accounts, found by name.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';
import { t } from '@shell';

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
    id: 'polls.people',
    section: 'polls',
    label: 'polls.people.search',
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

// --------------------------------------------------------------------------- groups

/**
 * A group on a people field: a group chat, an access tag or an organization
 * group you're in ("@@Family · 5 people"), whose members get the poll now
 * and later. GET /api/refs/groups finds them; GET /api/next/tags/groups/<id> says
 * who is in one ("Just the 4 people now").
 */
export interface GroupFound {
  readonly id: string;
  readonly name: string;
  readonly members: number;
  readonly state?: 'ok' | 'paused' | 'gone';
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const sizes = new WeakMap<SearchHit, number>();

/** "@@Family · 5 people": how a group shows in a people field. */
export function groupLabel(name: string, members: number): string {
  return t('polls.groups.chip', { name, count: members });
}

export function groupHit(group: GroupFound): SearchHit {
  const gone = group.state === 'gone';
  const hit: SearchHit = {
    ref: { kind: 'group', id: group.id, title: group.name },
    title: gone ? t('polls.groups.gone') : groupLabel(group.name, group.members),
    icon: 'users',
    ...(group.state === 'paused' ? { subtitle: t('polls.groups.paused') } : {}),
  };
  sizes.set(hit, group.members);
  return hit;
}

/** How many people a group hit had when found. */
export const groupSize = (hit: SearchHit): number => sizes.get(hit) ?? 0;

export const isGroupHit = (hit: SearchHit): boolean => hit.ref.kind === 'group';

/** Groups you're in matching the typed text ("@@fam" works too), without the ones in `skip`. */
export function groupsProvider(skip: () => readonly string[]): SearchProvider {
  return {
    id: 'polls.groups',
    section: 'polls',
    label: 'polls.groups.search',
    async search(_query, typed, { limit, signal }) {
      const wanted = typed.trim().replace(/^@@?/, '');
      if (!wanted) return [];
      const reply = await getEngine().http.get<unknown>('/api/refs/groups', { query: { q: wanted }, signal });
      const groups = isRaw(reply) && Array.isArray(reply['groups']) ? reply['groups'].filter(isRaw) : [];
      const left = new Set(skip());
      return groups
        .map((group) => ({ id: text(group['id']), name: text(group['name']), members: Number(group['members'] ?? 0) || 0 }))
        .filter((group) => group.id && !left.has(group.id))
        .slice(0, limit)
        .map((group) => groupHit(group));
    },
  };
}

/** Who is in a group now (only a group you're in names its people). */
export async function groupPeople(id: string): Promise<readonly string[]> {
  const reply = await getEngine().http.get<unknown>(`/api/next/tags/groups/${id}`);
  return isRaw(reply) && Array.isArray(reply['people']) ? reply['people'].filter((name): name is string => typeof name === 'string') : [];
}
