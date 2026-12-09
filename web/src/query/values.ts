// Reading the values of sizes, dates and ages, for compilers.
import { addDays, addMonths, fromISODate, parseDate, todayIn } from '@lib/time';
import type { PlainDate } from '@lib/time';

const SIZE_UNITS: Readonly<Record<string, number>> = { '': 1, b: 1, k: 1024, kb: 1024, m: 1024 ** 2, mb: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3 };

/** '5MB', '500k', '1.5 GB', '2048' to bytes; null when it isn't a size. */
export function parseSize(text: string): number | null {
  const match = /^(\d+(?:[.,]\d+)?)\s?([a-z]{0,2})$/i.exec(text.trim());
  if (!match?.[1]) return null;
  const unit = SIZE_UNITS[(match[2] ?? '').toLowerCase()];
  if (unit === undefined) return null;
  return Math.round(Number(match[1].replace(',', '.')) * unit);
}

/** A day as typed in a search ('2026-01-31', '31 Jan', 'yesterday', 'monday'): searches look back. */
export function parseQueryDate(text: string, today: PlainDate = todayIn()): PlainDate | null {
  return fromISODate(text.replaceAll('/', '-')) ?? parseDate(text, { today, prefer: 'past' });
}

export interface Age {
  readonly amount: number;
  readonly unit: 'd' | 'w' | 'm' | 'y';
}

/** older_than:7d, newer_than:2w, 3m, 1y. */
export function parseAge(text: string): Age | null {
  const match = /^(\d+)\s?([dwmy])$/i.exec(text.trim());
  if (!match?.[1] || !match[2]) return null;
  return { amount: Number(match[1]), unit: match[2].toLowerCase() as Age['unit'] };
}

/** The day an age reaches back to: 7d before today. */
export function ageStart(age: Age, today: PlainDate = todayIn()): PlainDate {
  switch (age.unit) {
    case 'd':
      return addDays(today, -age.amount);
    case 'w':
      return addDays(today, -7 * age.amount);
    case 'm':
      return addMonths(today, -age.amount);
    case 'y':
      return addMonths(today, -12 * age.amount);
  }
}
