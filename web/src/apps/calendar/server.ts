// Aird's calendar server (/api/calendar/*): what Stalwart can't tell a person
// directly — other people's free/busy, who to share with, ICS subscriptions,
// imports from a URL and holiday lists. Each part answers "not available" until
// the server has it, so the screens can say so instead of failing.
import { signal } from '@preact/signals';
import { getEngine, isEngineError } from '@engine';
import type { CalendarImportUrlRequest, CalendarImportUrlResult, CalendarSubscription, CalendarSubscriptionCreate, CalendarSubscriptionList, CalendarSubscriptionUpdate, FreeBusy } from '@contracts/wire.generated';
import type { BusyBlock } from './model/freebusy';
import { DAY_MS } from './model/time';

type Part = 'busy' | 'principals' | 'subscriptions' | 'import' | 'holidays';

/** Parts the server answered 404 (or 501) for: not there yet. */
export const missing = signal<ReadonlySet<Part>>(new Set());

export class NotAvailable extends Error {
  constructor(readonly part: Part) {
    super(`${part} is not available`);
  }
}

async function call<T>(part: Part, run: () => Promise<T>): Promise<T> {
  if (missing.peek().has(part)) throw new NotAvailable(part);
  try {
    return await run();
  } catch (error) {
    if (isEngineError(error) && (error.code === 'not_found' || error.status === 404 || error.status === 501)) {
      missing.value = new Set([...missing.peek(), part]);
      throw new NotAvailable(part);
    }
    throw error;
  }
}

// ---- free/busy (GET /api/calendar/freebusy: busy blocks only, never details) ----

/** The server's limits: people per request, and days per range. */
export const FREEBUSY_PEOPLE = 20;
export const FREEBUSY_DAYS = 42;

/** The contract's UtcInstant: whole seconds and 'Z'. */
const utcInstant = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/**
 * Busy times of each address (null: not an Aird person with a calendar, or not
 * readable just now); throws NotAvailable while the server lacks the part.
 */
export async function fetchBusy(addresses: readonly string[], from: number, to: number, signal?: AbortSignal): Promise<Map<string, BusyBlock[] | null>> {
  const out = new Map<string, BusyBlock[] | null>();
  const asked = [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(Boolean))].slice(0, FREEBUSY_PEOPLE);
  if (!asked.length) return out;
  const start = Math.floor(from / 1000) * 1000;
  const end = Math.min(Math.ceil(to / 1000) * 1000, start + FREEBUSY_DAYS * DAY_MS);
  const reply = await call('busy', () =>
    getEngine().http.get<FreeBusy>('/api/calendar/freebusy', { query: { people: asked.join(','), from: utcInstant(start), to: utcInstant(end) }, signal }),
  );
  for (const address of asked) {
    const person = reply.people[address];
    out.set(address, person?.status === 'ok' ? person.busy.map((block) => ({ start: Date.parse(block.start), end: Date.parse(block.end), kind: 'busy' })) : null);
  }
  return out;
}

// ---- people to share with ---------------------------------------------------

export interface PrincipalRow {
  readonly id: string;
  readonly username?: string;
  readonly name?: string;
  readonly address?: string;
}

export async function findPrincipals(q: string, signal?: AbortSignal): Promise<PrincipalRow[]> {
  const reply = await call('principals', () => getEngine().http.get<{ principals?: PrincipalRow[] }>('/api/calendar/principals', { query: { q }, signal }));
  return reply.principals ?? [];
}

/** The server names at most this many ids per request. */
export const PRINCIPAL_IDS = 20;

export async function principalsByIds(ids: readonly string[]): Promise<PrincipalRow[]> {
  const groups: string[][] = [];
  for (let at = 0; at < ids.length; at += PRINCIPAL_IDS) groups.push(ids.slice(at, at + PRINCIPAL_IDS));
  const replies = await Promise.all(groups.map((group) => call('principals', () => getEngine().http.get<{ principals?: PrincipalRow[] }>('/api/calendar/principals', { query: { ids: group.join(',') } }))));
  return replies.flatMap((reply) => reply.principals ?? []);
}

// ---- subscriptions ----------------------------------------------------------

export type Subscription = Readonly<CalendarSubscription>;

export const subscriptions = signal<readonly Subscription[] | null>(null);

export async function loadSubscriptions(): Promise<void> {
  try {
    const reply = await call('subscriptions', () => getEngine().http.get<Partial<CalendarSubscriptionList>>('/api/calendar/subscriptions'));
    subscriptions.value = reply.subscriptions ?? [];
  } catch {
    subscriptions.value = null;
  }
}

export async function subscribe(input: CalendarSubscriptionCreate): Promise<Subscription> {
  const made = await call('subscriptions', () => getEngine().http.post<CalendarSubscription>('/api/calendar/subscriptions', input));
  void loadSubscriptions();
  return made;
}

export async function changeSubscription(id: string, patch: CalendarSubscriptionUpdate): Promise<void> {
  await call('subscriptions', () => getEngine().http.patch(`/api/calendar/subscriptions/${encodeURIComponent(id)}`, patch));
  void loadSubscriptions();
}

export async function unsubscribe(id: string, keepEvents: boolean): Promise<void> {
  await call('subscriptions', () => getEngine().http.del(`/api/calendar/subscriptions/${encodeURIComponent(id)}`, { query: { keepEvents: keepEvents ? 1 : 0 } }));
  void loadSubscriptions();
}

export async function refreshSubscription(id: string): Promise<void> {
  await call('subscriptions', () => getEngine().http.post(`/api/calendar/subscriptions/${encodeURIComponent(id)}/refresh`));
  void loadSubscriptions();
}

/** webcal:// links are https feeds. */
export function feedUrl(text: string): string | null {
  const trimmed = text.trim().replace(/^webcals?:\/\//i, 'https://');
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

// ---- import from a URL ------------------------------------------------------

/** Fetches a feed on the server into the account's blobs, for CalendarEvent/parse. */
export async function importFromUrl(url: string, account: string): Promise<string> {
  const request: CalendarImportUrlRequest = { url, account };
  const reply = await call('import', () => getEngine().http.post<CalendarImportUrlResult>('/api/calendar/import-url', request));
  return reply.blobId;
}

// ---- holidays ---------------------------------------------------------------

export interface Holiday {
  readonly date: string;
  readonly name: string;
  readonly kind: 'national' | 'state' | 'optional';
}

export interface HolidayList {
  readonly holidays: readonly Holiday[];
  readonly regions: readonly { readonly code: string; readonly name: string }[];
}

/** Lists already asked for, kept for the page's life: they change once a year. */
const holidayCache = new Map<string, Promise<HolidayList>>();

/** Forget the lists asked for so far, so the next ask goes to the server. */
export function forgetHolidays(): void {
  holidayCache.clear();
}

export function fetchHolidays(country: string, region: string, year: number): Promise<HolidayList> {
  const key = `${country}|${region}|${year}`;
  let found = holidayCache.get(key);
  if (!found) {
    found = call('holidays', () => getEngine().http.get<HolidayList>('/api/calendar/holidays', { query: { country, region, year } }));
    found.catch(() => holidayCache.delete(key));
    holidayCache.set(key, found);
  }
  return found;
}
