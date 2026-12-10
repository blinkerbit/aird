// Repeat presets and a plain-words summary of a repeat rule ("Every 2 weeks on
// Monday and Thursday, 10 times").
import { t } from '@lib/i18n';
import { dayOfWeek, daysInMonth, formatDate, formatLocale } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { parseLocal } from './time';
import type { Frequency, NDay, RecurrenceRule, Weekday } from './types';
import { weekdayName, weekdayNumber } from './types';

export type RepeatPreset = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthlyDay' | 'monthlyNth' | 'monthlyLast' | 'yearly' | 'custom';

const WORK_DAYS: readonly Weekday[] = ['mo', 'tu', 'we', 'th', 'fr'];

/** Which occurrence of its weekday a date is in its month (1–5), and whether it is the last. */
export function nthInMonth(date: PlainDate): { nth: number; last: boolean } {
  const nth = Math.ceil(date.day / 7);
  return { nth, last: date.day + 7 > daysInMonth(date.year, date.month) };
}

export function presetRule(preset: RepeatPreset, start: PlainDate): RecurrenceRule | null {
  const day = weekdayName(dayOfWeek(start));
  switch (preset) {
    case 'daily':
      return { '@type': 'RecurrenceRule', frequency: 'daily' };
    case 'weekdays':
      return { '@type': 'RecurrenceRule', frequency: 'weekly', byDay: WORK_DAYS.map((d) => ({ '@type': 'NDay', day: d })) };
    case 'weekly':
      return { '@type': 'RecurrenceRule', frequency: 'weekly', byDay: [{ '@type': 'NDay', day }] };
    case 'monthlyDay':
      return { '@type': 'RecurrenceRule', frequency: 'monthly', byMonthDay: [start.day] };
    case 'monthlyNth':
      return { '@type': 'RecurrenceRule', frequency: 'monthly', byDay: [{ '@type': 'NDay', day, nthOfPeriod: Math.min(4, nthInMonth(start).nth) }] };
    case 'monthlyLast':
      return { '@type': 'RecurrenceRule', frequency: 'monthly', byDay: [{ '@type': 'NDay', day, nthOfPeriod: -1 }] };
    case 'yearly':
      return { '@type': 'RecurrenceRule', frequency: 'yearly' };
    default:
      return null;
  }
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

function plain(rule: RecurrenceRule): boolean {
  return (
    (rule.interval ?? 1) === 1 &&
    !rule.count &&
    !rule.until &&
    !rule.byMonth?.length &&
    !rule.byYearDay?.length &&
    !rule.byWeekNo?.length &&
    !rule.byHour?.length &&
    !rule.byMinute?.length &&
    !rule.bySecond?.length &&
    !rule.bySetPosition?.length
  );
}

function weeklyPreset(rule: RecurrenceRule, start: PlainDate): RepeatPreset {
  if (rule.byDay?.some((nd) => nd.nthOfPeriod)) return 'custom';
  const days = (rule.byDay ?? []).map((nd) => nd.day);
  if (sameSet(days, WORK_DAYS)) return 'weekdays';
  const day = weekdayName(dayOfWeek(start));
  return days.length === 0 || (days.length === 1 && days[0] === day) ? 'weekly' : 'custom';
}

function monthlyPreset(rule: RecurrenceRule, start: PlainDate): RepeatPreset {
  const byMonthDay = rule.byMonthDay ?? [];
  const byDay = rule.byDay ?? [];
  if (!byDay.length) {
    if (!byMonthDay.length) return 'monthlyDay';
    return byMonthDay.length === 1 && byMonthDay[0] === start.day ? 'monthlyDay' : 'custom';
  }
  const only = byDay.length === 1 && !byMonthDay.length ? byDay[0] : undefined;
  if (only?.day !== weekdayName(dayOfWeek(start))) return 'custom';
  if (only.nthOfPeriod === -1) return 'monthlyLast';
  return only.nthOfPeriod === Math.min(4, nthInMonth(start).nth) ? 'monthlyNth' : 'custom';
}

/** Nothing but the frequency (daily, yearly). */
const bare = (rule: RecurrenceRule) => !rule.byDay?.length && !rule.byMonthDay?.length;

const PRESET_OF: Partial<Record<Frequency, (rule: RecurrenceRule, start: PlainDate) => RepeatPreset>> = {
  daily: (rule) => (bare(rule) ? 'daily' : 'custom'),
  weekly: weeklyPreset,
  monthly: monthlyPreset,
  yearly: (rule) => (bare(rule) ? 'yearly' : 'custom'),
};

/** The preset a rule matches for an event starting on `start`, or 'custom'. */
export function presetOf(rules: readonly RecurrenceRule[] | null | undefined, start: PlainDate): RepeatPreset {
  if (!rules?.length) return 'none';
  const rule = rules[0];
  if (rules.length > 1 || !rule || !plain(rule)) return 'custom';
  return PRESET_OF[rule.frequency]?.(rule, start) ?? 'custom';
}

function weekdayLabel(day: Weekday, width: 'long' | 'short', locale: string): string {
  // 7 January 2001 was a Sunday.
  return formatDate({ year: 2001, month: 1, day: 7 + weekdayNumber(day) }, { weekday: width, timeZone: 'UTC' }, locale);
}

/** "Monday, Wednesday and Friday" in the UI language. */
export function listWeekdays(days: readonly Weekday[], width: 'long' | 'short' = 'long', locale = formatLocale()): string {
  const order = (d: Weekday) => (weekdayNumber(d) + 6) % 7; // Monday first
  const names = [...new Set(days)].sort((a, b) => order(a) - order(b)).map((d) => weekdayLabel(d, width, locale));
  try {
    return new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(names);
  } catch {
    return names.join(', ');
  }
}

function ordinal(nth: number): string {
  if (nth === -1) return t('calendar.repeat.nthLast');
  if (nth === -2) return t('calendar.repeat.nthSecondLast');
  const keys = ['calendar.repeat.nth1', 'calendar.repeat.nth2', 'calendar.repeat.nth3', 'calendar.repeat.nth4', 'calendar.repeat.nth5'] as const;
  const key = keys[nth - 1];
  return key ? t(key) : String(nth);
}

function nthDayLabel(nd: NDay, locale: string): string {
  const name = weekdayLabel(nd.day, 'long', locale);
  return nd.nthOfPeriod ? t('calendar.repeat.nthWeekday', { nth: ordinal(nd.nthOfPeriod), day: name }) : name;
}

function weeklyText(rule: RecurrenceRule, n: number, date: PlainDate, locale: string): string {
  const names = rule.byDay?.length ? rule.byDay.map((nd) => nd.day) : [weekdayName(dayOfWeek(date))];
  if (n === 1 && sameSet(names, WORK_DAYS)) return t('calendar.repeat.everyWeekday');
  const days = listWeekdays(names, 'long', locale);
  return n === 1 ? t('calendar.repeat.everyWeekOn', { days }) : t('calendar.repeat.everyNWeeksOn', { n, days });
}

const monthDayText = (day: number) => (day === -1 ? t('calendar.repeat.lastDay') : String(day));

function monthlyText(rule: RecurrenceRule, n: number, date: PlainDate, locale: string): string {
  const days = rule.byDay ?? [];
  if (!rule.byMonthDay?.length && days.length) {
    const on = days.map((nd) => nthDayLabel(nd, locale)).join(', ');
    return n === 1 ? t('calendar.repeat.everyMonthOnThe', { on }) : t('calendar.repeat.everyNMonthsOnThe', { n, on });
  }
  const on = rule.byMonthDay?.length ? rule.byMonthDay.map(monthDayText).join(', ') : String(date.day);
  return n === 1 ? t('calendar.repeat.everyMonthOnDay', { on }) : t('calendar.repeat.everyNMonthsOnDay', { n, on });
}

function yearlyText(n: number, date: PlainDate, locale: string): string {
  const on = formatDate(date, { day: 'numeric', month: 'long' }, locale);
  return n === 1 ? t('calendar.repeat.everyYearOn', { on }) : t('calendar.repeat.everyNYearsOn', { n, on });
}

function frequencyText(rule: RecurrenceRule, n: number, date: PlainDate, locale: string): string {
  switch (rule.frequency) {
    case 'daily':
      return n === 1 ? t('calendar.repeat.everyDay') : t('calendar.repeat.everyNDays', { n });
    case 'weekly':
      return weeklyText(rule, n, date, locale);
    case 'monthly':
      return monthlyText(rule, n, date, locale);
    case 'yearly':
      return yearlyText(n, date, locale);
    case 'hourly':
      return n === 1 ? t('calendar.repeat.everyHour') : t('calendar.repeat.everyNHours', { n });
    default:
      return t('calendar.repeat.custom');
  }
}

/** "…, 5 times" or "…, until 3 Mar 2027". */
function endText(rule: RecurrenceRule, text: string, locale: string): string {
  if (rule.count) return rule.count === 1 ? t('calendar.repeat.once', { text }) : t('calendar.repeat.times', { text, count: rule.count });
  const until = parseLocal(rule.until);
  if (!until) return text;
  return t('calendar.repeat.until', { text, date: formatDate(until.date, { day: 'numeric', month: 'short', year: 'numeric' }, locale) });
}

/** A rule in plain words. `start` is the event's start (LocalDateTime). */
export function describeRule(rule: RecurrenceRule, start: string | undefined, locale = formatLocale()): string {
  const date = parseLocal(start)?.date ?? { year: 2026, month: 1, day: 1 };
  let text = frequencyText(rule, Math.max(1, rule.interval ?? 1), date, locale);
  if (rule.byMonth?.length && rule.frequency !== 'yearly') {
    const months = rule.byMonth.map((m) => formatDate({ year: 2001, month: Number.parseInt(m, 10) || 1, day: 1 }, { month: 'long' }, locale));
    text = t('calendar.repeat.inMonths', { text, months: months.join(', ') });
  }
  return endText(rule, text, locale);
}

export function describeRules(rules: readonly RecurrenceRule[] | null | undefined, start: string | undefined): string {
  if (!rules?.length) return '';
  return rules.map((rule) => describeRule(rule, start)).join('; ');
}
