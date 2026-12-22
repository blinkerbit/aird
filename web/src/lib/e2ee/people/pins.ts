// Trust on first use (format §4): the first time this device checks someone's
// keys it remembers their identity and the newest log hash. Later answers must
// keep that identity and extend that log; anything else is a key change,
// kept until the person accepts it (after checking the safety number).
import { db, getPin, putPin, type PinEntry } from '../store';
import type { KeyChange } from '../types';
import { identityPin, type VerifiedPerson } from './verify';

/** A pin with the change it saw (not part of format §9's fields, which stay as they are). */
export interface StoredPin extends PinEntry {
  readonly change?: { readonly kind: NonNullable<KeyChange['kind']>; readonly at: number } | null;
}

export interface PinVerdict {
  /** A change this device hasn't accepted yet. */
  readonly change: StoredPin['change'];
  /**
   * The pin moved while this answer was fetched (another check got there
   * first): nothing was compared or written; fetch again and check with `final`.
   */
  readonly stale?: boolean;
}

/** Whether the pin no longer matches what `person` was fetched against. */
function movedOn(pin: StoredPin | undefined, person: VerifiedPerson): boolean {
  if (person.from) return pin?.logSeq !== person.from.seq || pin.logHash !== person.from.hash || !pin.facts;
  return pin !== undefined && pin.logSeq > person.logSeq;
}

/** Whether `person`'s log contains the pinned head: continued from it, or (read whole) has it. */
function keepsHead(pin: StoredPin, person: VerifiedPerson): boolean {
  if (pin.logSeq <= 0) return true;
  if (person.from) return person.from.seq === pin.logSeq && person.from.hash === pin.logHash;
  return person.entries.some((entry) => entry.seq === pin.logSeq && entry.hash === pin.logHash);
}

function compare(pin: StoredPin, person: VerifiedPerson): NonNullable<KeyChange['kind']> | null {
  if (person.broken) return 'broken';
  if (!keepsHead(pin, person)) return 'broken'; // the log shrank or forked
  const now = person.identity ? identityPin(person.identity) : null;
  if (!now || now.ed !== pin.gen1.ed || now.pqHash !== pin.gen1.pqHash) {
    const reset = person.entries.some((entry) => entry.seq > pin.logSeq && entry.kind === 'reset');
    return reset || person.resetInChain ? 'reset' : 'changed';
  }
  return person.resetInChain ? 'reset' : null;
}

/**
 * Check `person` against this device's pin; pin them the first time, and move
 * the pin's head (and facts) on when all is well.
 */
export async function checkPin(person: VerifiedPerson, opts: { final?: boolean; now?: number } = {}): Promise<PinVerdict> {
  const now = opts.now ?? Date.now();
  if (person.state !== 'on') return { change: null };
  const pin: StoredPin | undefined = await getPin(person.user);
  if (!pin?.change && !opts.final && movedOn(pin, person)) return { change: null, stale: true };
  if (!pin) {
    if (person.broken || !person.identity) return { change: { kind: 'broken', at: now } };
    await putPin(pinOf(person, now));
    return { change: null };
  }
  if (pin.change) return { change: pin.change };
  const kind = compare(pin, person);
  if (kind) {
    const change = { kind, at: now };
    await putPin({ ...pin, change } as StoredPin);
    return { change };
  }
  if (pin.logSeq !== person.logSeq || pin.logHash !== person.logHash || !pin.facts) {
    await putPin({ ...pin, logHash: person.logHash, logSeq: person.logSeq, facts: person.facts, seenAt: now });
  }
  return { change: null };
}

function pinOf(person: VerifiedPerson, now: number): PinEntry {
  return { user: person.user, gen1: identityPin(person.identity!), logHash: person.logHash, logSeq: person.logSeq, facts: person.facts, seenAt: now };
}

/** The person checked the safety number: remember their current keys (checked from the whole log). */
export async function acceptPin(person: VerifiedPerson, now = Date.now()): Promise<void> {
  if (person.broken || !person.identity) throw new Error('e2ee: these keys do not add up, so they cannot be accepted');
  await putPin(pinOf(person, now));
}

/** The pin's verified head and facts, when the next check may ask only for newer entries. */
export function pinBase(pin: StoredPin | undefined): { head: { seq: number; hash: string }; facts: NonNullable<PinEntry['facts']> } | null {
  if (!pin?.facts || pin.change || pin.logSeq <= 0 || !pin.logHash) return null;
  return { head: { seq: pin.logSeq, hash: pin.logHash }, facts: pin.facts };
}

/** Everyone with a change not yet accepted. */
export async function pendingChanges(): Promise<KeyChange[]> {
  const all = (await (await db()).getAll('pins')) as StoredPin[];
  return all.filter((pin) => pin.change).map((pin) => ({ user: pin.user, at: pin.change!.at, kind: pin.change!.kind }));
}
