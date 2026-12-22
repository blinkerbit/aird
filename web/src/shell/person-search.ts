// What '@' and '@@' suggest (the kinds in ./person-refs load this on the
// first search, so it stays out of the first load): Aird people (the
// directory, and people you mentioned lately for the sign alone), your
// contacts (every address book, through the browser's JMAP; only while
// Contacts is yours) and the groups you are in. Two people with the same name
// are told apart by their @username and address.
import type { RefOption, ResolvedRef } from '@contracts/refs';
import type { PersonRef } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { searchGroups, type RefGroup } from '@lib/refs/api';
import { refsUser } from '@lib/refs/config';
import { RECENT_KEY } from '@lib/refs/frecency';
import { resolveNow } from '@lib/refs/resolve';
import { t } from '@lib/i18n';
import { readStored } from '@lib/storage';
import { contactBooks, contactEmails, contactName } from './people';
import { groupIcon, groupKindName } from './person-refs';
import { usableSection } from './state';

/** /api/users/search answers from two characters. */
const DIRECTORY_MIN = 2;

type Args = Readonly<Record<string, unknown>>;

// ── People ─────────────────────────────────────────────────────────────────

interface DirectoryUser {
  readonly username?: unknown;
  readonly display_name?: unknown;
  readonly email?: unknown;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** "@ben · ben@example.net": what tells two people with the same name apart. */
export function personSubtitle(username: string, email = ''): string {
  return [username ? `@${username}` : '', email].filter(Boolean).join(' · ');
}

export function personOption(username: string, name = '', email = ''): RefOption {
  const avatar: PersonRef = {
    username,
    avatarUrl: `/api/avatar/${encodeURIComponent(username)}`,
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
  };
  return { kind: 'person', id: username, name: username, title: name || username, subtitle: personSubtitle(username, email), avatar };
}

/** A use counts half as much after this long (as lib/refs/frecency ranks them). */
const HALF_LIFE_MS = 14 * 24 * 3600 * 1000;

/** One remembered pick of `kind`, weighed by how often and how lately. */
function weightOf(use: unknown, kind: string, now: number): { readonly id: string; readonly weight: number } | null {
  if (!use || typeof use !== 'object') return null;
  const { k: key, n: count, at } = use as { readonly k?: unknown; readonly n?: unknown; readonly at?: unknown };
  if (typeof key !== 'string' || !(key.startsWith(`${kind}:`) || key.startsWith(`${kind}~`))) return null;
  const id = key.slice(kind.length + 1);
  if (!id) return null;
  const age = typeof at === 'number' ? Math.max(0, now - at) : HALF_LIFE_MS * 10;
  return { id, weight: (typeof count === 'number' ? count : 1) * 0.5 ** (age / HALF_LIFE_MS) };
}

/**
 * The ids (or token names) this person picked lately for a kind, most used
 * first, from what lib/refs/frecency keeps ('person:<id>' and 'person~<name>').
 */
export function recentIds(kind: string, limit: number, now = Date.now()): string[] {
  const all: unknown = readStored<unknown>(RECENT_KEY);
  const mine: unknown = all && typeof all === 'object' ? (all as Readonly<Record<string, unknown>>)[refsUser() ?? ''] : null;
  const weighed = (Array.isArray(mine) ? (mine as unknown[]) : [])
    .map((use) => weightOf(use, kind, now))
    .filter((entry): entry is { readonly id: string; readonly weight: number } => entry !== null);
  weighed.sort((a, b) => b.weight - a.weight);
  const ids: string[] = [];
  for (const { id } of weighed) {
    if (!ids.some((known) => known.toLowerCase() === id.toLowerCase())) ids.push(id);
    if (ids.length >= limit) break;
  }
  return ids;
}

/** People mentioned lately (the sign alone), with their current names; removed accounts left out. */
async function recentPeople(limit: number, typed = ''): Promise<RefOption[]> {
  const ids = recentIds('person', 20).filter((id) => /^[A-Za-z0-9_.-]+$/.test(id));
  if (!ids.length) return [];
  let found: readonly ResolvedRef[];
  try {
    found = await resolveNow(ids.map((name) => ({ kind: 'person' as const, name })));
  } catch {
    return [];
  }
  const wanted = typed.toLowerCase();
  return found
    .filter((item) => item.kind === 'person' && item.state === 'ok')
    .map((item) => personOption(item.entity?.id ?? item.name, item.title === item.name ? '' : item.title))
    .filter((option) => !wanted || option.title.toLowerCase().includes(wanted) || option.id.toLowerCase().includes(wanted))
    .slice(0, limit);
}

async function directory(typed: string, limit: number, signal: AbortSignal): Promise<RefOption[]> {
  const body = await getEngine().http.get<{ users?: unknown }>('/api/users/search', { query: { q: typed }, signal });
  const users = Array.isArray(body.users) ? (body.users as DirectoryUser[]) : [];
  return users
    .map((user) => ({ username: text(user?.username), name: text(user?.display_name), email: text(user?.email) }))
    .filter((user) => user.username !== '')
    .slice(0, limit)
    .map((user) => personOption(user.username, user.name, user.email.includes('@') ? user.email : ''));
}

/** Aird people for '@': people you mentioned lately first, then the directory. */
export async function searchPeople(typed: string, limit: number, signal: AbortSignal): Promise<RefOption[]> {
  const query = typed.trim();
  const recent = await recentPeople(limit, query);
  if (query.length < DIRECTORY_MIN) return recent;
  const found = await directory(query, limit, signal).catch((error: unknown) => {
    if (recent.length) return [] as RefOption[];
    throw error;
  });
  const seen = new Set<string>();
  const out: RefOption[] = [];
  // The directory knows addresses the recent list doesn't: its entry wins, in the recent one's place.
  const byId = new Map(found.map((option) => [option.id, option]));
  for (const option of [...recent.map((item) => byId.get(item.id) ?? item), ...found]) {
    if (seen.has(option.id)) continue;
    seen.add(option.id);
    out.push(option);
  }
  return out.slice(0, limit);
}

// ── Contacts ───────────────────────────────────────────────────────────────

export function contactOption(card: Args, accountId: string): RefOption | null {
  const id = text(card.id);
  if (!id || card.kind === 'group') return null;
  const name = contactName(card);
  const [email = ''] = contactEmails(card);
  if (!name && !email) return null;
  const avatar: PersonRef = { ...(name ? { name } : {}), ...(email ? { email } : {}) };
  // Your own card: only you can open it (others see the name in the chip).
  return { kind: 'contact', id, accountId, title: name || email, ...(email && name ? { subtitle: email } : {}), avatar, icon: 'contact', personal: true };
}

/** Your contacts for '@' (only with Contacts yours; nothing for the sign alone). */
export async function searchContacts(typed: string, limit: number, signal: AbortSignal): Promise<RefOption[]> {
  const query = typed.trim();
  if (!query || !(await usableSection('contacts'))) return [];
  const books = await contactBooks();
  if (!books.length || signal.aborted) return [];
  const answers = await getEngine().jmap(
    books.flatMap((accountId, index) => [
      ['ContactCard/query', { accountId, filter: { text: query }, limit }] as const,
      ['ContactCard/get', { accountId, '#ids': { resultOf: index * 2, path: '/ids' }, properties: ['id', 'kind', 'name', 'emails'] }] as const,
    ]),
  );
  const out: RefOption[] = [];
  books.forEach((accountId, index) => {
    const list = answers[index * 2 + 1]?.list;
    for (const card of Array.isArray(list) ? (list as Args[]) : []) {
      const option = contactOption(card, accountId);
      if (option) out.push(option);
    }
  });
  return out.slice(0, limit);
}

// ── Groups ─────────────────────────────────────────────────────────────────

export function groupOption(group: RefGroup): RefOption {
  const token = text(group.token);
  const name = token.startsWith('@@') ? token.slice(2) : '';
  const members = t('contacts.refs.group.members', { count: Math.max(0, Number(group.members) || 0) });
  return {
    kind: 'group',
    id: group.id,
    title: group.name || group.id,
    subtitle: `${groupKindName(group.id)} · ${members}`,
    icon: groupIcon(group.id),
    ...(name ? { name } : {}),
  };
}

/** The groups you are in for '@@' (GET /api/refs/groups). */
export async function searchGroupOptions(typed: string, limit: number, signal: AbortSignal): Promise<RefOption[]> {
  return (await searchGroups(typed.trim(), signal)).slice(0, limit).map(groupOption);
}
