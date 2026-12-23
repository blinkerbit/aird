// Repeat rules for tasks (docs/planner-api.md §2): the RRULE bodies the
// server expands with aird/plugins/collab/recurrence.py, said in words, and the
// first day a rule lands on. Only the rules the Planner makes are described
// in full; anything else reads as "Repeats". An end day (UNTIL) is kept and
// said ("Every day, until 31 Jan 2027").
import { t } from '@lib/i18n';
import type { PlainDate } from '@lib/time';
import { addDays, addMonths, compareDates, dayOfWeek, daysInMonth, formatDate, formatLocale, isValidDate, localTimeZone, toInstant, zonedParts } from '@lib/time';

export type Freq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
/** RRULE weekday codes, Sunday first (as dayOfWeek counts). */
export const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
export type DayCode = (typeof DAY_CODES)[number];
export const WEEKDAYS: readonly DayCode[] = ['MO', 'TU', 'WE', 'TH', 'FR'];

export interface Rule {
  readonly freq: Freq;
  readonly interval: number;
  /** Weekdays; with `nth` (1–4, or -1 for the last) the nth of them in the month. */
  readonly days: readonly DayCode[];
  readonly nth: number | null;
  /** Day of the month (1–31, or -1 for the last day). */
  readonly monthDay: number | null;
  /** The last moment it may land on, as RRULE writes it: 20270131T182959Z (UTC) or 20270131 (a day). */
  readonly until?: string | null;
}

/** The RRULE body: FREQ=WEEKLY;INTERVAL=2;BYDAY=MO. */
export function ruleText(rule: Rule): string {
  const parts = [`FREQ=${rule.freq}`];
  if (rule.interval > 1) parts.push(`INTERVAL=${rule.interval}`);
  const prefix = rule.nth === null ? '' : String(rule.nth);
  if (rule.days.length) parts.push(`BYDAY=${rule.days.map((day) => prefix + day).join(',')}`);
  if (rule.monthDay !== null) parts.push(`BYMONTHDAY=${rule.monthDay}`);
  if (rule.until) parts.push(`UNTIL=${rule.until}`);
  return parts.join(';');
}

const UNTIL = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/;

/** The UNTIL that ends a rule at the end of `day` in `zone` (RRULE's UTC form: 20270131T182959Z). */
export function untilEndOf(day: PlainDate, zone: string): string {
  const last = toInstant(addDays(day, 1), { hour: 0, minute: 0 }, zone) - 1000;
  return new Date(last).toISOString().replace(/\.\d{3}/, '').replace(/[-:]/g, '');
}

/** The day an UNTIL falls on in `zone` (a UTC one), or as written (a day, or a time without a zone). */
export function untilDay(until: string, zone: string): PlainDate | null {
  const match = UNTIL.exec(until);
  if (!match) return null;
  const [, year = '', month = '', day = '', hour, minute, second, utc] = match;
  if (!utc || hour === undefined) return isValidDate(Number(year), Number(month), Number(day)) ? { year: Number(year), month: Number(month), day: Number(day) } : null;
  const at = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  return Number.isNaN(at) ? null : zonedParts(at, zone).date;
}

const FREQS: readonly Freq[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];

/** A rule from its RRULE body, or null when it isn't one the Planner reads. */
export function readRule(text: string | null | undefined): Rule | null {
  if (!text) return null;
  const fields = new Map(
    text
      .replace(/^RRULE:/i, '')
      .split(';')
      .map((pair) => pair.split('=') as [string, string | undefined])
      .map(([key, value]) => [key.trim().toUpperCase(), (value ?? '').trim().toUpperCase()]),
  );
  const freq = fields.get('FREQ') as Freq | undefined;
  if (!freq || !FREQS.includes(freq)) return null;
  const interval = Number(fields.get('INTERVAL') ?? '1');
  let nth: number | null = null;
  const days: DayCode[] = [];
  for (const entry of (fields.get('BYDAY') ?? '').split(',').filter(Boolean)) {
    const match = /^([+-]?\d)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(entry);
    if (!match) return null;
    if (match[1]) nth = Number(match[1]);
    days.push(match[2] as DayCode);
  }
  const monthDay = fields.has('BYMONTHDAY') ? Number(fields.get('BYMONTHDAY')) : null;
  if (!Number.isInteger(interval) || interval < 1 || (monthDay !== null && !Number.isInteger(monthDay))) return null;
  const until = fields.get('UNTIL') ?? null;
  if (until !== null && !UNTIL.test(until)) return null;
  return { freq, interval, days, nth, monthDay, ...(until ? { until } : {}) };
}

function weekdayName(code: DayCode, locale: string): string {
  // 7 Jan 2001 was a Sunday.
  return formatDate({ year: 2001, month: 1, day: 7 + DAY_CODES.indexOf(code) }, { weekday: 'long' }, locale);
}

function listOf(names: readonly string[], locale: string): string {
  try {
    return new Intl.ListFormat(locale, { type: 'conjunction' }).format(names);
  } catch {
    return names.join(', ');
  }
}

const sameDays = (a: readonly DayCode[], b: readonly DayCode[]) => a.length === b.length && a.every((day) => b.includes(day));

function ordinalWord(nth: number): string {
  if (nth === -1) return t('planner.repeat.nth.last');
  return t(`planner.repeat.nth.${Math.min(Math.max(nth, 1), 4)}`);
}

/** "Every Monday", "Every 2 weeks", "Every last Friday", "Every month on the 15th", "Every day, until 31 Jan 2027" (its end day in `zone`). */
export function describeRule(text: string | null | undefined, locale = formatLocale(), zone = localTimeZone()): string {
  const rule = readRule(text);
  if (!rule) return text ? t('planner.repeat.custom') : t('planner.repeat.none');
  const said = ruleWords(rule, locale);
  const end = rule.until ? untilDay(rule.until, zone) : null;
  return end ? t('planner.repeat.until', { rule: said, day: formatDate(end, { day: 'numeric', month: 'short', year: 'numeric' }, locale) }) : said;
}

function ruleWords(rule: Rule, locale: string): string {
  const { freq, interval, days, nth, monthDay } = rule;
  if (freq === 'WEEKLY' && sameDays(days, WEEKDAYS) && interval === 1) return t('planner.repeat.weekdays');
  if (freq === 'WEEKLY' && days.length && nth === null) {
    const names = listOf(days.map((day) => weekdayName(day, locale)), locale);
    return interval > 1 ? t('planner.repeat.everyNWeeksOn', { count: interval, days: names }) : t('planner.repeat.everyDays', { days: names });
  }
  if (freq === 'MONTHLY' && nth !== null && days[0]) return t('planner.repeat.nthWeekday', { nth: ordinalWord(nth), day: weekdayName(days[0], locale) });
  if (freq === 'MONTHLY' && monthDay !== null) return monthDay === -1 ? t('planner.repeat.lastDay') : t('planner.repeat.monthDay', { day: monthDay });
  return t(`planner.repeat.every.${freq.toLowerCase()}`, { count: interval });
}

/** The nth (1–4, or -1: last) weekday `code` of a month, or null when it has none. */
export function nthWeekday(year: number, month: number, code: DayCode, nth: number): PlainDate | null {
  const target = DAY_CODES.indexOf(code);
  if (nth === -1) {
    const last = { year, month, day: daysInMonth(year, month) };
    return addDays(last, -((dayOfWeek(last) - target + 7) % 7));
  }
  const first = { year, month, day: 1 };
  const day = 1 + ((target - dayOfWeek(first) + 7) % 7) + (nth - 1) * 7;
  return isValidDate(year, month, day) ? { year, month, day } : null;
}

/** The first day on or after `from` that the rule lands on (its first due day). */
export function firstDay(text: string, from: PlainDate): PlainDate {
  const rule = readRule(text);
  if (rule?.freq === 'WEEKLY' && rule.days.length && rule.nth === null) return firstWeekday(rule, from) ?? from;
  if (rule?.freq === 'MONTHLY' && (rule.nth !== null || rule.monthDay !== null)) return firstMonthDay(rule, from) ?? from;
  return from;
}

function firstWeekday(rule: Rule, from: PlainDate): PlainDate | null {
  for (let step = 0; step < 7; step++) {
    const day = addDays(from, step);
    if (rule.days.includes(DAY_CODES[dayOfWeek(day)] ?? 'MO')) return day;
  }
  return null;
}

function firstMonthDay(rule: Rule, from: PlainDate): PlainDate | null {
  for (let step = 0; step < 24; step++) {
    const month = addMonths({ year: from.year, month: from.month, day: 1 }, step);
    const day = monthDayOf(rule, month.year, month.month);
    if (day && compareDates(day, from) >= 0) return day;
  }
  return null;
}

function monthDayOf(rule: Rule, year: number, month: number): PlainDate | null {
  const [code] = rule.days;
  if (rule.nth !== null && code) return nthWeekday(year, month, code, rule.nth);
  if (rule.monthDay === -1) return { year, month, day: daysInMonth(year, month) };
  return rule.monthDay !== null && isValidDate(year, month, rule.monthDay) ? { year, month, day: rule.monthDay } : null;
}

/** The repeat choices the Details panel offers for a task due on `due` (its weekday and day of the month). */
export function repeatChoices(due: PlainDate | null): readonly { readonly rule: string; readonly label: string }[] {
  const base: Rule = { freq: 'DAILY', interval: 1, days: [], nth: null, monthDay: null };
  const code = due ? (DAY_CODES[dayOfWeek(due)] ?? 'MO') : null;
  const rules: Rule[] = [
    base,
    { ...base, freq: 'WEEKLY', days: WEEKDAYS },
    { ...base, freq: 'WEEKLY', days: code ? [code] : [] },
    { ...base, freq: 'WEEKLY', interval: 2, days: code ? [code] : [] },
    { ...base, freq: 'MONTHLY', monthDay: due?.day ?? null },
  ];
  if (due && code && due.day + 7 > daysInMonth(due.year, due.month)) rules.push({ ...base, freq: 'MONTHLY', days: [code], nth: -1 });
  rules.push({ ...base, freq: 'YEARLY' });
  return rules.map((rule) => {
    const body = ruleText(rule);
    return { rule: body, label: describeRule(body) };
  });
}
