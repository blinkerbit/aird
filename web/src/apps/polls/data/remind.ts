// "Remind" on a poll (its organizer, the Planner): POST
// /api/next/polls/<id>/remind asks the people who may vote and haven't, at
// most once an hour. When the next one is allowed is kept on this device
// (and taken from the server's answer, or its 429 "too_soon"), so the button
// stays off for the hour even after a reload.
import { isEngineError } from '@engine';
import { remindPoll } from '@shell/parts/planner';
import { readStored, writeStored } from '@lib/storage';

const KEY = 'polls.reminded';
export const REMIND_EVERY_MS = 3_600_000;

type Reminded = Readonly<Record<string, number>>;

function stored(now: number): Reminded {
  const raw = readStored<unknown>(KEY);
  if (!raw || typeof raw !== 'object') return {};
  // Only the ones still waiting.
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > now));
}

/** When `pollId` may be reminded again (ms), or null when it may be now. */
export function nextRemind(pollId: string, now = Date.now()): number | null {
  return stored(now)[pollId] ?? null;
}

function keep(pollId: string, at: number, now: number): void {
  writeStored(KEY, { ...stored(now), [pollId]: at });
}

const timeOf = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
};

export class RemindTooSoon extends Error {
  constructor(readonly at: number) {
    super('polls: reminded less than an hour ago');
  }
}

/** Remind; resolves with how many people were asked. Throws RemindTooSoon (with when it may be next) or the server's refusal. */
export async function remind(pollId: string, now = Date.now()): Promise<number> {
  try {
    const reply = (await remindPoll(pollId)) as { sent?: unknown; nextAt?: unknown } | undefined;
    keep(pollId, timeOf(reply?.nextAt) ?? now + REMIND_EVERY_MS, now);
    return typeof reply?.sent === 'number' ? reply.sent : 0;
  } catch (error) {
    if (isEngineError(error) && error.status === 429) {
      const at = error.retryAfter ? now + error.retryAfter * 1000 : now + REMIND_EVERY_MS;
      keep(pollId, at, now);
      throw new RemindTooSoon(at);
    }
    throw error;
  }
}
