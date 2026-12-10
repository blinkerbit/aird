// Dates, times and time zones without a library: plain calendar dates and wall
// times, conversion to instants in any IANA zone through Intl, typed-date
// parsing ("tomorrow", "fri", "9 dec", "12/9", "+3d") and cached formatters.
import { currentLanguage } from '@lib/i18n';

export interface PlainDate {
  readonly year: number;
  /** 1–12 */
  readonly month: number;
  readonly day: number;
}

export interface PlainTime {
  readonly hour: number;
  readonly minute: number;
}

const DAY_MS = 86_400_000;

// ── Locale ──────────────────────────────────────────────────────────────────

/**
 * The locale for formatting: the browser's regional variant of the UI language
 * when there is one (UI "en" + browser "en-IN" formats as en-IN), else the UI
 * language itself.
 */
export function formatLocale(): string {
  const language = currentLanguage();
  const preferred = typeof navigator === 'undefined' ? [] : navigator.languages;
  return preferred.find((tag) => tag.toLowerCase().startsWith(`${language.toLowerCase()}-`)) ?? language;
}

interface WeekInfoLocale {
  getWeekInfo?: () => { firstDay: number };
  weekInfo?: { firstDay: number };
}

/** First day of the week for a locale: 0 = Sunday … 6 = Saturday. */
export function weekStartFor(locale: string): number {
  try {
    const info = new Intl.Locale(locale) as Intl.Locale & WeekInfoLocale;
    const firstDay = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
    if (firstDay) return firstDay % 7; // Intl: 1 = Monday … 7 = Sunday
  } catch {
    // Unknown locale: fall through.
  }
  return /-(US|CA|MX|BR|JP|KR|PH|IL|ZA|SA)\b/i.test(locale) || locale === 'en' ? 0 : 1;
}

/** Whether the locale writes times on a 12-hour clock. */
export function uses12Hour(locale: string): boolean {
  const cycle = formatter(locale, { hour: 'numeric' }).resolvedOptions().hourCycle;
  return cycle === 'h11' || cycle === 'h12';
}

/** Order of day, month and year in the locale's numeric dates. */
export function dateOrder(locale: string): 'dmy' | 'mdy' | 'ymd' {
  const parts = formatter(locale, { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' }).formatToParts(
    Date.UTC(2001, 1, 3),
  );
  const order = parts
    .filter((part) => part.type === 'day' || part.type === 'month' || part.type === 'year')
    .map((part) => part.type[0])
    .join('');
  return order === 'mdy' || order === 'ymd' ? order : 'dmy';
}

// ── Formatting ──────────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();

/** A cached Intl.DateTimeFormat. */
export function formatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, found);
  }
  return found;
}

export function formatDate(
  date: PlainDate,
  options: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' },
  locale = formatLocale(),
): string {
  return formatter(locale, { ...options, timeZone: 'UTC' }).format(toUTC(date));
}

export function formatTime(time: PlainTime, locale = formatLocale()): string {
  return formatter(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(Date.UTC(2001, 0, 1, time.hour, time.minute));
}

export function formatInstant(ms: number, options: Intl.DateTimeFormatOptions, timeZone?: string, locale = formatLocale()): string {
  return formatter(locale, timeZone ? { ...options, timeZone } : options).format(ms);
}

/** "today", "tomorrow", "in 3 days", "last week"… for a date relative to `today`. */
export function relativeDay(date: PlainDate, today: PlainDate, locale = formatLocale()): string {
  const days = daysBetween(today, date);
  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(days, 'day');
}

/** "1 h 30 min" style durations. */
export function formatDuration(minutes: number, locale = formatLocale()): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const unit = (value: number, kind: 'hour' | 'minute') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: kind, unitDisplay: 'short' }).format(value);
  if (!hours) return unit(rest, 'minute');
  return rest ? `${unit(hours, 'hour')} ${unit(rest, 'minute')}` : unit(hours, 'hour');
}

// ── Plain dates ─────────────────────────────────────────────────────────────

function toUTC(date: PlainDate): number {
  return Date.UTC(date.year, date.month - 1, date.day);
}

function fromUTC(ms: number): PlainDate {
  const d = new Date(ms);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** A valid date from parts; overflowing parts roll over (31 Feb → 3 Mar). */
export function plainDate(year: number, month: number, day: number): PlainDate {
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  // Date.UTC maps years 0–99 to 1900–1999; set the year explicitly.
  if (year >= 0 && year < 100) d.setUTCFullYear(year);
  return fromUTC(d.getTime());
}

export function isValidDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addDays(date: PlainDate, days: number): PlainDate {
  return fromUTC(toUTC(date) + days * DAY_MS);
}

/** Adds months, keeping the day where possible (31 Jan + 1 month → 28/29 Feb). */
export function addMonths(date: PlainDate, months: number): PlainDate {
  const index = date.year * 12 + (date.month - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return { year, month, day: Math.min(date.day, daysInMonth(year, month)) };
}

export function compareDates(a: PlainDate, b: PlainDate): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

export function sameDate(a: PlainDate | null | undefined, b: PlainDate | null | undefined): boolean {
  return !!a && !!b && compareDates(a, b) === 0;
}

export function daysBetween(from: PlainDate, to: PlainDate): number {
  return Math.round((toUTC(to) - toUTC(from)) / DAY_MS);
}

/** 0 = Sunday … 6 = Saturday. */
export function dayOfWeek(date: PlainDate): number {
  return new Date(toUTC(date)).getUTCDay();
}

export function startOfWeek(date: PlainDate, weekStart: number): PlainDate {
  return addDays(date, -((dayOfWeek(date) - weekStart + 7) % 7));
}

/** Six weeks of dates covering the month, starting on `weekStart`. */
export function monthGrid(year: number, month: number, weekStart: number): PlainDate[][] {
  let cursor = startOfWeek({ year, month, day: 1 }, weekStart);
  const weeks: PlainDate[][] = [];
  for (let week = 0; week < 6; week++) {
    const days: PlainDate[] = [];
    for (let day = 0; day < 7; day++) {
      days.push(cursor);
      cursor = addDays(cursor, 1);
    }
    weeks.push(days);
  }
  return weeks;
}

export function clampDate(date: PlainDate, min?: PlainDate | null, max?: PlainDate | null): PlainDate {
  if (min && compareDates(date, min) < 0) return min;
  if (max && compareDates(date, max) > 0) return max;
  return date;
}

export function toISODate(date: PlainDate): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`;
}

export function fromISODate(text: string): PlainDate | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return isValidDate(year, month, day) ? { year, month, day } : null;
}

export function toISOTime(time: PlainTime): string {
  return `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
}

export function compareTimes(a: PlainTime, b: PlainTime): number {
  return a.hour - b.hour || a.minute - b.minute;
}

export function minutesOf(time: PlainTime): number {
  return time.hour * 60 + time.minute;
}

export function timeFromMinutes(total: number): PlainTime {
  const wrapped = ((total % 1440) + 1440) % 1440;
  return { hour: Math.floor(wrapped / 60), minute: wrapped % 60 };
}

// ── Time zones ──────────────────────────────────────────────────────────────

export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Zones browsers may still name the old way, and their names now. Chrome lists
 * Asia/Calcutta, so a search for "Kolkata" would find nothing, and Aird's
 * server knows only the current names. One table for every section and page.
 */
export const RENAMED_ZONES: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
};

const FORMER_ZONES: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(RENAMED_ZONES).map(([old, now]) => [now, old]));

/** Whether this browser knows the zone. */
export function isKnownZone(zone: string): boolean {
  try {
    formatter('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** A zone by its current name ('Asia/Calcutta' → 'Asia/Kolkata'), when this browser knows that name. */
export function currentZoneName(zone: string): string {
  const now = RENAMED_ZONES[zone];
  return now && isKnownZone(now) ? now : zone;
}

/** The old name of a renamed zone ('Asia/Kolkata' → 'Asia/Calcutta'), so searches find either. */
export function formerZoneName(zone: string): string | null {
  return FORMER_ZONES[zone] ?? null;
}

/** The zone this device is in, by its current name. */
export function deviceZone(): string {
  return currentZoneName(localTimeZone());
}

/** Wall-clock date and time of an instant in a zone. */
export function zonedParts(ms: number, timeZone: string): { date: PlainDate; time: PlainTime; second: number } {
  const parts = formatter('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(ms);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  let year = get('year');
  if (parts.find((part) => part.type === 'era')?.value === 'BC') year = 1 - year;
  return {
    date: { year, month: get('month'), day: get('day') },
    time: { hour: get('hour') % 24, minute: get('minute') },
    second: get('second'),
  };
}

/** The zone's UTC offset at an instant, in minutes (east positive). */
export function offsetMinutes(ms: number, timeZone: string): number {
  const { date, time, second } = zonedParts(ms, timeZone);
  const wall = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute, second);
  return Math.round((wall - Math.floor(ms / 1000) * 1000) / 60_000);
}

/**
 * The instant a wall-clock date and time names in a zone. Like Temporal's
 * "compatible": a time skipped by a clock change moves forward by the gap; a
 * time that happens twice resolves to the earlier one.
 */
export function toInstant(date: PlainDate, time: PlainTime, timeZone: string): number {
  const wall = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute);
  const before = offsetMinutes(wall - DAY_MS, timeZone);
  const after = offsetMinutes(wall + DAY_MS, timeZone);
  const early = wall - before * 60_000;
  const late = wall - after * 60_000;
  const earlyFits = offsetMinutes(early, timeZone) === before;
  const lateFits = offsetMinutes(late, timeZone) === after;
  if (earlyFits && lateFits) return Math.min(early, late);
  if (earlyFits) return early;
  if (lateFits) return late;
  return early; // in a gap: the earlier offset pushes the time past the change
}

/** Today's date in a zone (the device's by default). */
export function todayIn(timeZone = localTimeZone(), now = Date.now()): PlainDate {
  return zonedParts(now, timeZone).date;
}

// ── Parsing typed input ─────────────────────────────────────────────────────

const EN_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const EN_WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function localNames(locale: string, kind: 'month' | 'weekday'): string[][] {
  // For each month (or weekday), its long and short names in the locale.
  const names: string[][] = [];
  const count = kind === 'month' ? 12 : 7;
  for (let index = 0; index < count; index++) {
    const ms = kind === 'month' ? Date.UTC(2001, index, 15) : Date.UTC(2001, 0, 7 + index); // 7 Jan 2001 was a Sunday
    const forms = (['long', 'short'] as const).map((width) =>
      formatter(locale, { [kind]: width, timeZone: 'UTC' })
        .format(ms)
        .toLocaleLowerCase(locale)
        .replace(/\.$/, ''),
    );
    names.push(forms);
  }
  return names;
}

function matchName(word: string, english: readonly string[], local: readonly string[][]): number | null {
  if (word.length < 2) return null;
  const prefix = word.length >= 3;
  for (let index = 0; index < english.length; index++) {
    if (prefix && (english[index] ?? '').startsWith(word)) return index;
    const forms = local[index] ?? [];
    if (forms.some((form) => form === word || (prefix && form.startsWith(word)))) return index;
  }
  return null;
}

export interface ParseDateOptions {
  today: PlainDate;
  locale?: string;
  /** Which year a date without one lands in, and which way bare weekdays look. */
  prefer?: 'future' | 'past';
  weekStart?: number;
}

type Resolved = Required<Pick<ParseDateOptions, 'today' | 'locale' | 'prefer'>> & ParseDateOptions;
/** A parser returns a date, null for "this is mine but invalid", or undefined for "not mine". */
type DateParser = (text: string, options: Resolved) => PlainDate | null | undefined;

const WORDS: Record<string, number> = { today: 0, tod: 0, now: 0, tomorrow: 1, tmrw: 1, tmr: 1, tom: 1, yesterday: -1, yest: -1 };

const UNITS: Record<string, 'd' | 'w' | 'm' | 'y'> = {
  d: 'd', day: 'd', days: 'd',
  w: 'w', wk: 'w', wks: 'w', week: 'w', weeks: 'w',
  m: 'm', mo: 'm', mos: 'm', month: 'm', months: 'm',
  y: 'y', yr: 'y', yrs: 'y', year: 'y', years: 'y',
};

function withYear(month: number, day: number, year: number | null, options: Resolved): PlainDate | null {
  if (year !== null) return isValidDate(year, month, day) ? { year, month, day } : null;
  const { today, prefer } = options;
  const fits = (y: number) => isValidDate(y, month, day);
  let candidate = today.year;
  if (!fits(candidate) && !fits(candidate + 1)) return null;
  const order = fits(candidate) ? compareDates({ year: candidate, month, day }, today) : 0;
  if (prefer === 'future' && order < 0) candidate += 1;
  if (prefer === 'past' && order > 0) candidate -= 1;
  return fits(candidate) ? { year: candidate, month, day } : null;
}

function fullYear(text: string): number {
  const value = Number(text);
  return text.length <= 2 ? 2000 + value : value;
}

const parseWord: DateParser = (text, { today }) => (text in WORDS ? addDays(today, WORDS[text] ?? 0) : undefined);

const parseRelative: DateParser = (text, { today }) => {
  const match = /^(?:in )?([+-])?\s*(\d{1,4})\s*([a-z]+)( ago| from now)?$/.exec(text);
  const unit = match ? UNITS[match[3] ?? ''] : undefined;
  if (!match || !unit) return undefined;
  const amount = Number(match[2]) * (match[1] === '-' || match[4] === ' ago' ? -1 : 1);
  if (unit === 'm') return addMonths(today, amount);
  if (unit === 'y') return addMonths(today, amount * 12);
  return addDays(today, amount * (unit === 'w' ? 7 : 1));
};

const parseWeekday: DateParser = (text, options) => {
  const match = /^(next |this |last )?([\p{L}.]+)$/u.exec(text);
  if (!match) return undefined;
  const target = matchName((match[2] ?? '').replace(/\.$/, ''), EN_WEEKDAYS, localNames(options.locale, 'weekday'));
  if (target === null) return undefined;
  const { today, prefer } = options;
  const modifier = match[1]?.trim();
  if (modifier === 'next') {
    const weekStart = options.weekStart ?? weekStartFor(options.locale);
    return addDays(addDays(startOfWeek(today, weekStart), 7), (target - weekStart + 7) % 7);
  }
  if (modifier === 'last' || (prefer === 'past' && !modifier)) {
    return addDays(today, -((dayOfWeek(today) - target + 7) % 7 || 7));
  }
  return addDays(today, (target - dayOfWeek(today) + 7) % 7 || 7);
};

const parseIso: DateParser = (text) => {
  const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return isValidDate(year, month, day) ? { year, month, day } : null;
};

const parseNumeric: DateParser = (text, options) => {
  const match = /^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2}|\d{4}))?$/.exec(text);
  if (!match) return undefined;
  const [a, b] = [Number(match[1]), Number(match[2])];
  const [month, day] = dateOrder(options.locale) === 'mdy' ? [a, b] : [b, a];
  return withYear(month, day, match[3] ? fullYear(match[3]) : null, options);
};

const parseDayOfMonth: DateParser = (text, { today, prefer }) => {
  if (!/^\d{1,2}$/.test(text)) return undefined;
  const day = Number(text);
  let base: PlainDate = today;
  if (prefer === 'future' && day < today.day) base = addMonths({ ...today, day: 1 }, 1);
  if (prefer === 'past' && day > today.day) base = addMonths({ ...today, day: 1 }, -1);
  return isValidDate(base.year, base.month, day) ? { year: base.year, month: base.month, day } : null;
};

/** "9 dec", "dec 9", "december 9 2027", "9 dec 27", "dec 2027". */
const parseMonthName: DateParser = (text, options) => {
  const months = localNames(options.locale, 'month');
  let month: number | null = null;
  const numbers: string[] = [];
  for (const word of text.split(' ')) {
    if (/^\d+$/.test(word)) {
      numbers.push(word);
      continue;
    }
    const found = matchName(word.replace(/\.$/, ''), EN_MONTHS, months);
    if (found === null || month !== null) return undefined;
    month = found + 1;
  }
  if (month === null || numbers.length === 0 || numbers.length > 2) return undefined;
  const [first = '', second] = numbers;
  if (numbers.length === 1 && first.length === 4) return { year: Number(first), month, day: 1 };
  return withYear(month, Number(first), second ? fullYear(second) : null, options);
};

const PARSERS: readonly DateParser[] = [parseWord, parseRelative, parseWeekday, parseIso, parseNumeric, parseDayOfMonth, parseMonthName];

/** Read a typed date. Returns null when the text isn't a date. */
export function parseDate(input: string, options: ParseDateOptions): PlainDate | null {
  const locale = options.locale ?? formatLocale();
  const resolved: Resolved = { ...options, locale, prefer: options.prefer ?? 'future' };
  const text = input
    .trim()
    .toLocaleLowerCase(locale)
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(\d)(st|nd|rd|th)\b/g, '$1');
  if (!text) return null;
  for (const parser of PARSERS) {
    const result = parser(text, resolved);
    if (result !== undefined) return result;
  }
  return null;
}

function to24Hour(hour: number, meridiem: string | undefined): number | null {
  if (!meridiem) return hour <= 23 ? hour : null;
  if (hour < 1 || hour > 12) return null;
  if (meridiem === 'a') return hour % 12;
  return (hour % 12) + 12;
}

/** Read a typed time: "3pm", "3:30 pm", "15:30", "1530", "9", "noon", "15h30". */
export function parseTime(input: string): PlainTime | null {
  const text = input.trim().toLowerCase().replace(/\s+/g, '').replace(/\./g, '');
  if (text === 'noon' || text === 'midday') return { hour: 12, minute: 0 };
  if (text === 'midnight') return { hour: 0, minute: 0 };
  const match = /^(\d{1,2})(?:[:h]?(\d{2}))?(a|am|p|pm)?$/.exec(text);
  if (!match) return null;
  const minute = match[2] ? Number(match[2]) : 0;
  const hour = to24Hour(Number(match[1]), match[3]?.[0]);
  if (hour === null || minute > 59) return null;
  return { hour, minute };
}
