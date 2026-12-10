// People to invite. The shell's peopleSearch finds contacts (every address book
// the person can read) and Aird users, one hit per address; contact groups come
// from here and add every member at once.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';

interface CardRow {
  readonly id: string;
  readonly uid?: string;
  readonly kind?: string;
  readonly name?: { readonly full?: string; readonly components?: readonly { readonly kind?: string; readonly value?: string }[] };
  readonly emails?: Readonly<Record<string, { readonly address?: string; readonly pref?: number }>>;
  readonly members?: Readonly<Record<string, boolean>>;
}

export interface Member {
  readonly address: string;
  readonly name: string;
}

const BAD_EMAIL_CHAR = /[\s<>"]/;

/** One @, something before it, and a dot inside the domain; no spaces, quotes or brackets. */
export function isEmail(text: string): boolean {
  const value = text.trim();
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@') || BAD_EMAIL_CHAR.test(value)) return false;
  const domain = value.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

function cardName(card: CardRow): string {
  if (card.name?.full) return card.name.full;
  const parts = (card.name?.components ?? []).filter((part) => part.kind === 'given' || part.kind === 'surname').map((part) => part.value ?? '');
  return parts.join(' ').trim();
}

function cardEmails(card: CardRow): string[] {
  return Object.values(card.emails ?? {})
    .sort((a, b) => (a.pref ?? 100) - (b.pref ?? 100))
    .map((email) => (email.address ?? '').trim().toLowerCase())
    .filter(Boolean);
}

/** A typed address, as a hit like peopleSearch's. */
export function personHit(address: string, name: string): SearchHit {
  const email = address.trim().toLowerCase();
  return { ref: { kind: 'person', id: email, title: name || email }, title: name || email, subtitle: email, icon: 'user', person: { email, ...(name ? { name } : {}) } };
}

/** Group hits keep their members here until they're picked. */
const groupMembers = new Map<string, readonly Member[]>();

/** Who a picked hit adds: a group's members, or the one person (by address). */
export function membersOfHit(hit: SearchHit): Member[] {
  if (hit.ref.kind === 'contacts.card') return [...(groupMembers.get(hit.ref.id) ?? [])];
  const address = (hit.person?.email ?? (hit.ref.id.includes('@') ? hit.ref.id : '')).toLowerCase();
  if (!address) return [];
  const name = hit.person?.name ?? (hit.title === address ? '' : hit.title);
  return [{ address, name }];
}

async function membersOf(account: string, uids: readonly string[]): Promise<Member[]> {
  const engine = getEngine();
  const replies = await engine.jmap(uids.slice(0, 50).map((uid) => ['ContactCard/query', { accountId: account, filter: { uid }, limit: 1 }] as const));
  const ids = replies.flatMap((reply) => (Array.isArray(reply.ids) ? (reply.ids as string[]) : []));
  if (!ids.length) return [];
  const [got] = await engine.jmap([['ContactCard/get', { accountId: account, ids, properties: ['name', 'emails'] }]]);
  const cards = Array.isArray(got?.list) ? (got.list as CardRow[]) : [];
  return cards.flatMap((card) => {
    const address = cardEmails(card)[0];
    return address ? [{ address, name: cardName(card) }] : [];
  });
}

/** A group as one hit, its members' names under it. */
async function groupHit(account: string, card: CardRow): Promise<SearchHit | null> {
  const uids = Object.keys(card.members ?? {}).filter((uid) => card.members?.[uid]);
  const members = uids.length ? await membersOf(account, uids) : [];
  if (!members.length) return null;
  const id = `group:${card.id}`;
  const name = cardName(card);
  groupMembers.set(id, members);
  return { ref: { kind: 'contacts.card', id, accountId: account, title: name }, title: name, subtitle: members.map((member) => member.name || member.address).join(', '), icon: 'users' };
}

/** Contact groups whose name matches. */
export function groupsProvider(account: string | null): SearchProvider {
  return {
    id: 'calendar-people-groups',
    section: 'calendar',
    label: 'calendar.people.groups',
    async search(_query, text, { limit, signal }) {
      const q = text.trim();
      if (q.length < 2 || !account) return [];
      const [, got] = await getEngine().jmap([
        ['ContactCard/query', { accountId: account, filter: { text: q }, limit: 50 }],
        ['ContactCard/get', { accountId: account, '#ids': { resultOf: 0, path: '/ids' }, properties: ['uid', 'kind', 'name', 'members'] }],
      ]);
      if (signal.aborted) return [];
      const groups = (Array.isArray(got?.list) ? (got.list as CardRow[]) : []).filter((card) => card.kind === 'group');
      const hits = await Promise.all(groups.slice(0, limit).map((card) => groupHit(account, card)));
      return hits.filter((hit): hit is SearchHit => hit !== null);
    },
  };
}
