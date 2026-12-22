// People for pickers and the command bar: the person's contacts (every address
// book they can read, through the JMAP gateway) and Aird's own users (by name
// or username, from /api/users/search). One hit per email address, plus one
// per Aird user whose address isn't already listed. Each hit's `person` says
// who it is; ref.id is the address in lower case, or 'user:<username>'.
//
//   <Picker label={t('calendar.guests')} providers={[peopleSearch]} … />
import type { SearchHit, SearchProvider } from '@contracts/search';
import type { PersonRef } from '@contracts/wire.generated';
import { CAPABILITIES, getEngine } from '@engine';
import type { Engine } from '@engine';

/** /api/users/search answers from two characters. */
const DIRECTORY_MIN = 2;
/** Address books searched at most (own first, then shared ones). */
const MAX_BOOKS = 5;

type Args = Readonly<Record<string, unknown>>;

interface DirectoryUser {
  readonly username: string;
  readonly display_name?: string;
  /** Sent only if the server shares addresses in the directory. */
  readonly email?: string;
}

/** A contact card's name: its full name, or its parts joined. */
export function contactName(card: Args): string {
  const name = card.name;
  if (!name || typeof name !== 'object') return '';
  const { full, components } = name as Args;
  if (typeof full === 'string' && full.trim()) return full.trim();
  if (!Array.isArray(components)) return '';
  return components
    .map((part) => (part && typeof part === 'object' ? (part as Args).value : null))
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    .join(' ');
}

/** The card's addresses, preferred first. */
export function contactEmails(card: Args): string[] {
  const emails = card.emails;
  if (!emails || typeof emails !== 'object') return [];
  return Object.values(emails as Args)
    .filter((email): email is Args => !!email && typeof email === 'object' && typeof (email as Args).address === 'string')
    .sort((a, b) => (typeof a.pref === 'number' ? a.pref : 101) - (typeof b.pref === 'number' ? b.pref : 101))
    .map((email) => String(email.address).trim())
    .filter((address) => address.includes('@'));
}

/**
 * Under the name: the address, and an Aird user's @username, so two people
 * with the same name are told apart.
 */
function subtitleOf(person: PersonRef): string | undefined {
  const handle = person.username ? `@${person.username}` : '';
  if (person.email) return person.name || handle ? [handle, person.email].filter(Boolean).join(' · ') : undefined;
  return handle || undefined;
}

function personHit(person: PersonRef, score: number, accountId?: string): SearchHit {
  const id = person.email ? person.email.toLowerCase() : `user:${person.username ?? ''}`;
  const title = person.name || person.email || person.username || id;
  const subtitle = subtitleOf(person);
  return {
    ref: { kind: 'person', id, title, ...(accountId ? { accountId } : {}) },
    title,
    ...(subtitle ? { subtitle } : {}),
    icon: 'user',
    score,
    person,
  };
}

/** The address books to search: the person's own first, then shared ones (at most five). */
export async function contactBooks(engine: Engine = getEngine()): Promise<string[]> {
  const session = await engine.jmapSession();
  const primary = session.primaryAccounts[CAPABILITIES.contacts];
  return Object.entries(session.accounts)
    .filter(([, account]) => CAPABILITIES.contacts in account.accountCapabilities)
    .map(([id]) => id)
    .sort((a, b) => Number(b === primary) - Number(a === primary))
    .slice(0, MAX_BOOKS);
}

async function searchContacts(engine: Engine, text: string, limit: number): Promise<SearchHit[]> {
  const books = await contactBooks(engine);
  if (!books.length) return [];
  const answers = await engine.jmap(
    books.flatMap((accountId, index) => [
      ['ContactCard/query', { accountId, filter: { text }, limit }] as const,
      ['ContactCard/get', { accountId, '#ids': { resultOf: index * 2, path: '/ids' }, properties: ['name', 'emails'] }] as const,
    ]),
  );
  const hits: SearchHit[] = [];
  books.forEach((accountId, index) => {
    const list = answers[index * 2 + 1]?.list;
    if (!Array.isArray(list)) return;
    for (const card of list as Args[]) {
      const name = contactName(card);
      for (const email of contactEmails(card)) hits.push(personHit({ email, ...(name ? { name } : {}) }, 1 - hits.length / 1000, accountId));
    }
  });
  return hits;
}

async function searchDirectory(engine: Engine, text: string, signal: AbortSignal): Promise<SearchHit[]> {
  if (text.length < DIRECTORY_MIN) return [];
  const body = await engine.http.get<{ users?: unknown }>('/api/users/search', { query: { q: text }, signal });
  const users = Array.isArray(body.users) ? (body.users as DirectoryUser[]) : [];
  return users
    .filter((user) => typeof user?.username === 'string' && user.username !== '')
    .map((user, index) => {
      const name = typeof user.display_name === 'string' ? user.display_name.trim() : '';
      const email = typeof user.email === 'string' && user.email.includes('@') ? user.email : '';
      const person: PersonRef = {
        username: user.username,
        avatarUrl: `/api/avatar/${encodeURIComponent(user.username)}`,
        ...(name ? { name } : {}),
        ...(email ? { email } : {}),
      };
      return personHit(person, 0.5 - index / 1000);
    });
}

/** Contacts first; an Aird user with a listed address adds their username and picture to it. */
function merge(contacts: readonly SearchHit[], users: readonly SearchHit[], limit: number): SearchHit[] {
  const byId = new Map<string, SearchHit>();
  for (const hit of contacts) if (!byId.has(hit.ref.id)) byId.set(hit.ref.id, hit);
  for (const hit of users) {
    const known = byId.get(hit.ref.id);
    if (!known) {
      byId.set(hit.ref.id, hit);
      continue;
    }
    byId.set(hit.ref.id, { ...known, person: { ...hit.person, ...known.person, ...(hit.person?.username ? { username: hit.person.username } : {}), ...(hit.person?.avatarUrl ? { avatarUrl: hit.person.avatarUrl } : {}) } });
  }
  return [...byId.values()].slice(0, limit);
}

/** Search people. Uses the running engine; a missing half (no contacts, directory down) leaves the other. */
export const peopleSearch: SearchProvider = {
  id: 'core.people',
  section: 'core',
  label: 'core.people.search',
  async search(_query, raw, { limit, signal }) {
    const text = raw.trim();
    if (!text) return [];
    const engine = getEngine();
    const [contacts, users] = await Promise.allSettled([searchContacts(engine, text, limit), searchDirectory(engine, text, signal)]);
    if (signal.aborted) return [];
    if (contacts.status === 'rejected' && users.status === 'rejected') throw users.reason;
    return merge(contacts.status === 'fulfilled' ? contacts.value : [], users.status === 'fulfilled' ? users.value : [], limit);
  },
};
