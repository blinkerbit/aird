// People to invite: Aird users (their mailbox is username@<mail domain>) and
// contacts, including contact groups, which add every member.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';

interface UserRow {
  readonly username: string;
  readonly display_name?: string;
}

interface CardRow {
  readonly id: string;
  readonly uid?: string;
  readonly kind?: string;
  readonly name?: { readonly full?: string; readonly components?: readonly { readonly kind?: string; readonly value?: string }[] };
  readonly emails?: Readonly<Record<string, { readonly address?: string; readonly pref?: number }>>;
  readonly members?: Readonly<Record<string, boolean>>;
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

/** A hit for one address: id is the address; groups carry their member addresses in `url`. */
export function personHit(address: string, name: string, subtitle?: string): SearchHit {
  return { ref: { kind: 'person', id: address.toLowerCase(), title: name || address }, title: name || address, subtitle: subtitle ?? address, icon: 'user' };
}

export function usersProvider(domain: string | null): SearchProvider {
  return {
    id: 'calendar-people-users',
    section: 'calendar',
    label: 'calendar.people.users',
    async search(_query, text, { limit, signal }) {
      const q = text.trim();
      if (q.length < 2 || !domain) return [];
      const reply = await getEngine().http.get<{ users?: readonly UserRow[] }>('/api/users/search', { query: { q }, signal });
      return (reply.users ?? []).slice(0, limit).map((user) => personHit(`${user.username}@${domain}`, user.display_name || user.username));
    },
  };
}

/** Group hits keep their members' addresses here until they're picked. */
export const groupMembers = new Map<string, readonly { address: string; name: string }[]>();

/** A card's hits: one per address, or a group as one hit (its members are added together). */
async function cardHits(account: string, card: CardRow): Promise<SearchHit[]> {
  const name = cardName(card);
  if (card.kind !== 'group') return cardEmails(card).map((address) => personHit(address, name));
  const uids = Object.keys(card.members ?? {}).filter((uid) => card.members?.[uid]);
  const members = uids.length ? await membersOf(account, uids) : [];
  if (!members.length) return [];
  const id = `group:${card.id}`;
  groupMembers.set(id, members);
  return [{ ref: { kind: 'contacts.card', id, accountId: account, title: name }, title: name, subtitle: members.map((m) => m.name || m.address).join(', '), icon: 'users' }];
}

export function contactsProvider(account: string | null): SearchProvider {
  return {
    id: 'calendar-people-contacts',
    section: 'calendar',
    label: 'calendar.people.contacts',
    async search(_query, text, { limit, signal }) {
      const q = text.trim();
      if (q.length < 2 || !account) return [];
      const engine = getEngine();
      const [found] = await engine.jmap([['ContactCard/query', { accountId: account, filter: { text: q }, limit }]]);
      if (signal.aborted) return [];
      const ids = Array.isArray(found?.ids) ? (found.ids as string[]) : [];
      if (!ids.length) return [];
      const [got] = await engine.jmap([['ContactCard/get', { accountId: account, ids, properties: ['uid', 'kind', 'name', 'emails', 'members'] }]]);
      const cards = Array.isArray(got?.list) ? (got.list as CardRow[]) : [];
      const hits: SearchHit[] = [];
      for (const card of cards) hits.push(...(await cardHits(account, card)));
      return hits.slice(0, limit);
    },
  };
}

async function membersOf(account: string, uids: readonly string[]): Promise<{ address: string; name: string }[]> {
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
