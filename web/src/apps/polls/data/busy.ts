// When the people of a time poll are busy at its slots (the Planner, flag
// 'planner'): GET /api/calendar/freebusy, busy blocks only (the same call the
// calendar's free/busy uses; Polls can't import the calendar). Usernames go in
// as they are; at most 20 people and 42 days. Anything the server can't say
// (the calendar_freebusy flag off, a person without a calendar) is "unknown",
// never "free".
import type { FreeBusy } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import type { PollOption } from './model';
import { slotOf } from './model';

export const BUSY_PEOPLE = 20;
const BUSY_DAYS = 42;
const DAY_MS = 86_400_000;

export type BusyMark = 'free' | 'busy' | 'unknown';

/** Each person's busy blocks (ms), or null when the server couldn't say. */
export type BusyMap = ReadonlyMap<string, readonly { readonly start: number; readonly end: number }[] | null>;

const utc = (at: number) => new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/** The span the slots cover (clipped to what the server answers for), or null without slots. */
export function slotsSpan(options: readonly PollOption[]): { readonly from: number; readonly to: number } | null {
  const slots = options.map(slotOf).filter((slot) => slot !== null);
  if (!slots.length) return null;
  const from = Math.min(...slots.map((slot) => slot.start));
  const to = Math.min(Math.max(...slots.map((slot) => slot.end)), from + BUSY_DAYS * DAY_MS);
  return { from, to };
}

export async function fetchPollBusy(people: readonly string[], from: number, to: number, signal?: AbortSignal): Promise<BusyMap> {
  const asked = [...new Set(people.map((name) => name.trim().toLowerCase()).filter(Boolean))].slice(0, BUSY_PEOPLE);
  const out = new Map<string, { start: number; end: number }[] | null>();
  if (!asked.length || to <= from) return out;
  const reply = await getEngine().http.get<FreeBusy>('/api/calendar/freebusy', { query: { people: asked.join(','), from: utc(from), to: utc(to) }, signal });
  for (const name of asked) {
    const person = reply.people[name];
    out.set(name, person?.status === 'ok' ? person.busy.map((block) => ({ start: Date.parse(block.start), end: Date.parse(block.end) })) : null);
  }
  return out;
}

/** Whether `name` is free for the whole of `option`'s slot. */
export function markOf(busy: BusyMap, name: string, option: PollOption): BusyMark {
  const slot = slotOf(option);
  const blocks = busy.get(name.toLowerCase());
  if (!slot || !blocks) return 'unknown';
  return blocks.some((block) => block.start < slot.end && block.end > slot.start) ? 'busy' : 'free';
}
