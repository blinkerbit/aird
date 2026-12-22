// Other people's keys: fetched from /api/keys/people, checked (./verify),
// compared with this device's pins (./pins) and kept for a minute. Spaces use
// it to check who signed an epoch and to find each member's newest bundle.
// The key log comes in pages of up to 2000 entries (followed through logNext
// before anything is checked); with a pin, only the entries after its
// verified head are asked for.
import { getLog, getPeople, PEOPLE_PER_CALL, type PersonAnswer } from '../api';
import { getPin } from '../store';
import { checkPin, acceptPin, pendingChanges, pinBase } from './pins';
import { verifyPerson, type VerifiedBase, type VerifiedPerson } from './verify';
import type { KeyChange } from '../types';

export interface Person extends VerifiedPerson {
  /** A key change this device hasn't accepted (null when all is well). */
  readonly change: { readonly kind: NonNullable<KeyChange['kind']>; readonly at: number } | null;
  /** Usable for sharing keys: on, checked and no unaccepted change. */
  readonly trusted: boolean;
}

const TTL_MS = 60_000;
/** More pages than this (2000 entries each) is not a real log. */
export const MAX_LOG_PAGES = 200;
const cache = new Map<string, { readonly at: number; readonly person: Promise<Person> }>();

export class LogPagingError extends Error {
  constructor(user: string, why: string) {
    super(`e2ee: ${user}'s key log can't be read whole (${why})`);
    this.name = 'LogPagingError';
  }
}

/** The answer with every page of its log: follows logNext until it is null. */
async function allPages(answer: PersonAnswer): Promise<PersonAnswer> {
  if (answer.state !== 'on' || answer.logNext === null || answer.logNext === undefined) return answer;
  const log = [...(answer.log ?? [])];
  let next: number | null = answer.logNext;
  let pages = 0;
  while (next !== null) {
    pages += 1;
    if (pages > MAX_LOG_PAGES) throw new LogPagingError(answer.user, 'too many pages');
    const page = await getLog(answer.user, next);
    const after: number | null = page.logNext ?? null;
    if (after !== null && after <= next) throw new LogPagingError(answer.user, 'logNext went backwards');
    log.push(...(page.log ?? []));
    next = after;
  }
  return { ...answer, log, logNext: null };
}

/** One person's whole answer, and the pinned head it continues from (null: the log from the start). */
export interface Fetched {
  readonly answer: PersonAnswer;
  readonly base: VerifiedBase | null;
}

/** Fetch people with every log page; from each usable pin's head unless `whole`. */
export async function fetchPeople(users: readonly string[], opts: { whole?: boolean } = {}): Promise<Map<string, Fetched>> {
  const bases = new Map<string, VerifiedBase>();
  if (!opts.whole) {
    for (const user of users) {
      const base = pinBase(await getPin(user));
      if (base) bases.set(user, base);
    }
  }
  const list = await getPeople(users, new Map([...bases].map(([user, base]) => [user, base.head.seq])));
  const out = new Map<string, Fetched>();
  for (const user of users) {
    const answer = await allPages(list.find((item) => item.user === user) ?? { user, state: 'off' as const });
    let base = bases.get(user) ?? null;
    // A server that sent the log from the start anyway: check it whole (the pin still has to be in it).
    const first = answer.log?.[0];
    if (base && first && first.seq <= base.head.seq) base = null;
    out.set(user, { answer, base });
  }
  return out;
}

async function judge(fetched: Fetched, final = false): Promise<Person> {
  const person = verifyPerson(fetched.answer, fetched.base ?? undefined);
  const verdict = await checkPin(person, { final });
  // Another check moved the pin on meanwhile: fetch again from where it is now, and decide then.
  if (verdict.stale) return judge((await fetchPeople([person.user])).get(person.user)!, true);
  const change = verdict.change ?? null;
  return { ...person, change, trusted: person.state === 'on' && !person.broken && !change };
}

/** Fetch and judge one person now (no cache): the answer and the checked person. */
export async function loadPerson(user: string): Promise<{ answer: PersonAnswer; person: Person }> {
  const fetched = (await fetchPeople([user])).get(user)!;
  const judged = await judge(fetched);
  cache.set(user, { at: Date.now(), person: Promise.resolve(judged) });
  return { answer: fetched.answer, person: judged };
}

/** Fetch and check people (cached for a minute unless `fresh`). */
export async function people(users: readonly string[], opts: { fresh?: boolean } = {}): Promise<Map<string, Person>> {
  const now = Date.now();
  const wanted = [...new Set(users)];
  const missing = wanted.filter((user) => {
    const hit = cache.get(user);
    return opts.fresh || !hit || now - hit.at > TTL_MS;
  });
  for (let at = 0; at < missing.length; at += PEOPLE_PER_CALL) {
    const batch = missing.slice(at, at + PEOPLE_PER_CALL);
    const answers = fetchPeople(batch);
    for (const user of batch) {
      const person = answers.then((found) => judge(found.get(user)!));
      person.catch(() => cache.delete(user));
      cache.set(user, { at: now, person });
    }
  }
  const out = new Map<string, Person>();
  for (const user of wanted) out.set(user, await cache.get(user)!.person);
  return out;
}

export async function person(user: string, opts: { fresh?: boolean } = {}): Promise<Person> {
  return (await people([user], opts)).get(user)!;
}

/** Remember someone's current keys (after the safety number check). */
export async function acceptKeyChange(user: string): Promise<void> {
  cache.delete(user);
  const { answer } = (await fetchPeople([user], { whole: true })).get(user)!;
  if (answer.state !== 'on') throw new Error('e2ee: no such person');
  await acceptPin(verifyPerson(answer));
  cache.delete(user);
}

export function keyChanges(): Promise<KeyChange[]> {
  return pendingChanges();
}

/** Forget cached answers (a live 'keys' event, sign-out). */
export function forgetPeople(user?: string): void {
  if (user) cache.delete(user);
  else cache.clear();
}
