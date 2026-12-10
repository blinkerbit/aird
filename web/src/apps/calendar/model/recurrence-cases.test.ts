// The repeat cases shared with the server's expander (aird/next/calendar/recurrence.py):
// tests/next/calendar/recurrence_cases.json, written by the booking server. Both
// expanders must give these answers, so busy times and the calendar agree.
import { describe, expect, it } from 'vitest';
import { expand } from './recur';
import type { CalendarEvent } from './types';

interface Case {
  readonly name: string;
  /** JSCalendar as Stalwart stores it. */
  readonly event: Readonly<Record<string, unknown>>;
  /** The zone for floating and all-day times. */
  readonly zone: string | null;
  readonly from: string;
  readonly to: string;
  /** The occurrences overlapping [from, to), by start, in UTC. */
  readonly expect: readonly { readonly id: string | null; readonly start: string; readonly end: string }[];
}

const HERE = (import.meta as unknown as { dirname: string }).dirname;
const CASES = `${HERE}/../../../../../tests/next/calendar/recurrence_cases.json`;
// Node's fs, named at run time: tests run in Node, but web/ has no Node types,
// and module imports can't reach outside web/.
const NODE_FS = 'node:fs';

async function load(file: string): Promise<readonly Case[]> {
  const fs = (await import(/* @vite-ignore */ NODE_FS)) as { readFileSync: (path: string, encoding: 'utf8') => string };
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { cases: Case[] }).cases;
  } catch (error) {
    // Not in this checkout until the booking server's branch is merged.
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  }
}

const cases = await load(CASES);

function utc(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

describe('the repeat cases shared with the server', () => {
  if (!cases.length) it.todo('run once tests/next/calendar/recurrence_cases.json is in this checkout');

  for (const item of cases) {
    it(item.name, () => {
      const event = item.event as unknown as CalendarEvent;
      const found = expand(event, { from: Date.parse(item.from), to: Date.parse(item.to), zone: item.zone ?? 'UTC', limit: 5000 });
      expect(found.map((instance) => ({ id: instance.recurrenceId, start: utc(instance.start), end: utc(instance.end) }))).toEqual(item.expect);
    });
  }
});
