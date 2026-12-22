// People on a tag: Aird accounts, found by name (the same search the old Tags
// page used), and groups you're in (a group chat, another of your tags, an
// organization group), whose members are on the tag now and later.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';
import { t } from '@shell';
import type { GroupChoice, GroupInfo } from './api';

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export function personHit(username: string, name = ''): SearchHit {
  return {
    ref: { kind: 'person', id: username },
    title: name || username,
    icon: 'user',
    ...(name && name !== username ? { subtitle: username } : {}),
  };
}

/** "@@Family · 5 people": how a group shows in a people field. */
export function groupLabel(name: string, members: number): string {
  return t('tags.groups.chip', { name, count: members });
}

const sizes = new WeakMap<SearchHit, number>();

export function groupHit(group: Pick<GroupChoice, 'id' | 'name' | 'members'> & { readonly state?: GroupInfo['state'] }): SearchHit {
  const gone = group.state === 'gone';
  const hit: SearchHit = {
    ref: { kind: 'group', id: group.id, title: group.name },
    title: gone ? t('tags.groups.gone') : groupLabel(group.name, group.members),
    icon: 'users',
    ...(group.state === 'paused' ? { subtitle: t('tags.groups.paused') } : {}),
  };
  sizes.set(hit, group.members);
  return hit;
}

/** How many people a group hit had when found. */
export const groupSize = (hit: SearchHit): number => sizes.get(hit) ?? 0;

export const isGroupHit = (hit: SearchHit) => hit.ref.kind === 'group';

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

/** Groups you are in matching the typed text ("@@fam" works too), without the ones in `skip` or the tag itself. */
export function groupsProvider(skip: () => readonly string[]): SearchProvider {
  return {
    id: 'tags.groups',
    section: 'tags',
    label: 'tags.groups.search',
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
