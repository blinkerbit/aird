// Natural-language task entry (docs/planner-api.md §10, docs/planner-release.md C):
// "call vendor fri 5pm @ben !high #work" reads as a due time, a person, a
// priority and a tag, each with where it is in the text and how to say it
// ("Fri 26 Dec, 17:00"). The screens show each part as a chip while the line
// is typed; Enter moves them into the task's fields and leaves the rest of the
// text (captureFields, rest). Pure, so the calendar and chat can use it too.
//
// What is read, in English (dates build on lib/time parseDate and parseTime):
//   due     today, tomorrow, tonight, fri, next fri, this fri, 9 dec, dec 9th,
//           12/1 (in the locale's order), 2026-12-30, in 3 days, in 2 weeks,
//           in 2 hours, end of week, end of month, next week, next month,
//           this weekend, and a time: 5pm, 5:30 pm, 17:00, at 5, noon, midnight,
//           morning, evening ("fri 5pm", "tomorrow at noon", "5pm tomorrow").
//           "by", "due", "on", "before", "until" in front belong to it.
//   start   from mon, starting 9 dec; "from mon to fri" is a start and a due.
//   repeat  daily, weekly, monthly, yearly, every day, every weekday,
//           every 2 weeks, every other week, every monday, every mon and thu,
//           every last fri, every first monday, every 15th, on mondays.
//   person  @ben (one of the people given: username, or a first name).
//   priority !urgent !high !normal !low (or !1 … !4).
//   label   #errands
//
// What is not, so ordinary words stay words: a month alone ("Ask May about
// it", "march"), "sat", "sun" and "wed" alone ("sat down"), "tom" and "now",
// bare numbers ("buy 15 eggs"), small fractions ("1/2 cup"), a.m./p.m. without
// a number, references and links ($$list, https://…), e-mail addresses.
//
// Choices where English is ambiguous: a weekday names the coming one, today
// included ("fri" on a Friday is today, unless the time given has passed);
// "next fri" is the Friday of next week (as the date fields read it); a bare
// hour after "at" from 1 to 7 is in the afternoon ("at 5" is 17:00); a time
// without a day is today, or tomorrow once it has passed; "end of week" is the
// coming Friday.
import { t } from '@lib/i18n';
import type { PlainDate, PlainTime } from '@lib/time';
import {
  addDays,
  addMonths,
  compareDates,
  dayOfWeek,
  daysBetween,
  daysInMonth,
  formatDate,
  formatLocale,
  formatTime,
  minutesOf,
  parseDate,
  parseTime,
  startOfWeek,
  toInstant,
  toISODate,
  toISOTime,
  weekStartFor,
  zonedParts,
} from '@lib/time';
import type { DayCode, Freq } from './repeat';
import { DAY_CODES, describeRule, firstDay, ruleText, WEEKDAYS } from './repeat';
import type { TaskPriority } from './types';

export type CaptureKind = 'due' | 'start' | 'repeat' | 'person' | 'priority' | 'label';

export interface When {
  /** 'YYYY-MM-DD'. */
  readonly date: string;
  /** 'HH:MM', or null for a day without a time. */
  readonly time: string | null;
  /** The instant: that time on that day, else 09:00 (due) or 00:00 (start), in the zone. */
  readonly at: string;
}

interface Span {
  /** Where the words are in the text (end exclusive). */
  readonly start: number;
  readonly end: number;
  /** How the chip says it ("Fri 26 Dec, 17:00"). */
  readonly label: string;
}

export type CapturePart =
  | (Span & { readonly kind: 'due' | 'start'; readonly value: When })
  | (Span & { readonly kind: 'repeat'; readonly value: { readonly rule: string; readonly first: string } })
  | (Span & { readonly kind: 'person'; readonly value: string })
  | (Span & { readonly kind: 'priority'; readonly value: TaskPriority })
  | (Span & { readonly kind: 'label'; readonly value: string });

export interface CapturePerson {
  readonly username: string;
  readonly name?: string;
}

export interface CaptureOptions {
  /** Now, in milliseconds (tests pin it). */
  readonly now: number;
  /** The IANA zone the words mean (the person's). */
  readonly zone: string;
  /** For numeric dates (12/1) and the labels; default: the formatting locale. */
  readonly locale?: string;
  /** Who @name may name. */
  readonly people?: readonly CapturePerson[];
  readonly weekStart?: number;
  /** Parts kept as words (✕ on a chip): their partKey(). */
  readonly keep?: Iterable<string>;
}

export interface Capture {
  /** The text without the parts' words, tidied. */
  readonly text: string;
  readonly parts: readonly CapturePart[];
}

// ------------------------------------------------------------------- words

interface Token {
  readonly start: number;
  readonly end: number;
  /** As typed, without surrounding punctuation. */
  readonly raw: string;
  /** Lower case. */
  readonly word: string;
  /** A reference, link or address: never part of a phrase. */
  readonly skip: boolean;
}

const LEADING = /^[("'“‘[]+/;
const TRAILING = new Set(')"\'”’],.;:?!');

/** How many closing marks end a word ("fri)," ends with two). */
function trailing(word: string): number {
  let count = 0;
  while (count < word.length && TRAILING.has(word.charAt(word.length - 1 - count))) count++;
  return count;
}
const NOT_WORDS = /:\/\/|^(?:\$\$|%%|>>|~\/|\/\/|@@|!!|##)|^[^@\s]+@[^@\s]/;

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  for (const match of text.matchAll(/\S+/g)) {
    const whole = match[0];
    const at = match.index;
    const lead = LEADING.exec(whole)?.[0].length ?? 0;
    let core = whole.slice(lead);
    const trail = trailing(core);
    if (trail && trail < core.length) core = core.slice(0, core.length - trail);
    if (!core) continue;
    out.push({ start: at + lead, end: at + lead + core.length, raw: core, word: core.toLowerCase(), skip: NOT_WORDS.test(core) });
  }
  return out;
}

const WEEKDAY_WORDS: Readonly<Record<string, number>> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3, weds: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};
/** Short names that are words too ("sat down", "sun cream", "wed in May"): a day only with a lead word or a time. */
const WEAK_DAYS: ReadonlySet<string> = new Set(['sun', 'wed', 'sat']);
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DUE_LEADS: ReadonlySet<string> = new Set(['by', 'due', 'on', 'before', 'until', 'till', 'til']);
const START_LEADS: ReadonlySet<string> = new Set(['from', 'starting', 'starts', 'start']);
const RANGE_WORDS: ReadonlySet<string> = new Set(['to', 'until', 'till', 'til', '-', '–']);
const DAYPARTS: Readonly<Record<string, PlainTime>> = {
  morning: { hour: 9, minute: 0 },
  afternoon: { hour: 15, minute: 0 },
  evening: { hour: 18, minute: 0 },
  night: { hour: 20, minute: 0 },
};
const ORDINALS: Readonly<Record<string, number>> = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, last: -1 };
const PRIORITIES: Readonly<Record<string, TaskPriority>> = { urgent: 'urgent', high: 'high', normal: 'normal', medium: 'normal', low: 'low', '1': 'urgent', '2': 'high', '3': 'normal', '4': 'low' };

function weekdayOf(word: string | undefined): number | null {
  return word !== undefined && Object.hasOwn(WEEKDAY_WORDS, word) ? (WEEKDAY_WORDS[word] ?? null) : null;
}

/** "mondays" (after "on" or "every"). */
function pluralWeekday(word: string | undefined): number | null {
  if (!word?.endsWith('s') || word.length < 7) return null;
  const single = weekdayOf(word.slice(0, -1));
  return single !== null && word.slice(0, -1).length > 4 ? single : null;
}

function monthOf(word: string | undefined): number | null {
  if (!word || word.length < 3) return null;
  const at = MONTHS.findIndex((name) => name === word || (word.length >= 3 && name.startsWith(word)) || (word === 'sept' && name === 'september'));
  return at < 0 ? null : at + 1;
}

const DAY_NUMBER = /^(\d{1,2})(?:st|nd|rd|th)?$/;

// ------------------------------------------------------------------- reading

interface Ctx {
  readonly today: PlainDate;
  /** Minutes past midnight now, in the zone. */
  readonly minutes: number;
  readonly now: number;
  readonly zone: string;
  readonly locale: string;
  readonly weekStart: number;
}

interface DateRead {
  readonly len: number;
  readonly date: PlainDate;
  readonly time?: PlainTime;
  /** A word that is a day only with a lead word or a time ("sat"). */
  readonly weak?: boolean;
  /** A weekday that is today: next week's once the time given has passed. */
  readonly today?: boolean;
}

interface TimeRead {
  readonly len: number;
  readonly time: PlainTime;
}

type Words = readonly Token[];

const wordAt = (words: Words, at: number): string | undefined => {
  const token = words[at];
  return token && !token.skip ? token.word : undefined;
};

/** The coming `target` weekday, today included. */
function coming(ctx: Ctx, target: number): DateRead {
  const step = (target - dayOfWeek(ctx.today) + 7) % 7;
  return { len: 1, date: addDays(ctx.today, step), today: step === 0 };
}

function endOfWeek(ctx: Ctx): PlainDate {
  return coming(ctx, 5).date;
}

type Unit = 'd' | 'w' | 'm' | 'y' | 'h' | 'min';
const UNITS: readonly (readonly [RegExp, Unit])[] = [
  [/^(?:days?|d)$/, 'd'],
  [/^(?:weeks?|wks?)$/, 'w'],
  [/^months?$/, 'm'],
  [/^(?:years?|yrs?)$/, 'y'],
  [/^(?:hours?|hrs?|h)$/, 'h'],
  [/^(?:minutes?|mins?)$/, 'min'],
];

function unitOf(word: string): Unit | null {
  return UNITS.find(([pattern]) => pattern.test(word))?.[1] ?? null;
}

/** "a", "an" or a number up to 999. */
function amountOf(word: string): number | null {
  if (word === 'a' || word === 'an') return 1;
  return /^\d{1,3}$/.test(word) ? Number(word) : null;
}

function relative(words: Words, at: number, ctx: Ctx): DateRead | null {
  const amountWord = wordAt(words, at + 1);
  const unit = wordAt(words, at + 2);
  if (!amountWord || !unit) return null;
  const amount = amountOf(amountWord);
  if (amount === null) return null;
  const kind = unitOf(unit);
  if (!kind) return null;
  if (kind === 'h' || kind === 'min') {
    const { date, time } = zonedParts(ctx.now + amount * (kind === 'h' ? 3_600_000 : 60_000), ctx.zone);
    return { len: 3, date, time };
  }
  if (kind === 'm' || kind === 'y') return { len: 3, date: addMonths(ctx.today, amount * (kind === 'y' ? 12 : 1)) };
  return { len: 3, date: addDays(ctx.today, amount * (kind === 'w' ? 7 : 1)) };
}

/** "end of week", "end of the month", "end of day". */
function endOf(words: Words, at: number, ctx: Ctx): DateRead | null {
  if (wordAt(words, at) !== 'end' || wordAt(words, at + 1) !== 'of') return null;
  const the = wordAt(words, at + 2) === 'the' ? 1 : 0;
  const what = wordAt(words, at + 2 + the);
  const len = 3 + the;
  if (what === 'week') return { len, date: endOfWeek(ctx) };
  if (what === 'month') return { len, date: { ...ctx.today, day: daysInMonth(ctx.today.year, ctx.today.month) } };
  if (what === 'day') return { len, date: ctx.today, time: { hour: 17, minute: 0 } };
  return null;
}

/** "next fri", "this fri", "next week", "next month", "this weekend". */
function nextOrThis(words: Words, at: number, ctx: Ctx): DateRead | null {
  const which = wordAt(words, at);
  if (which !== 'next' && which !== 'this') return null;
  const what = wordAt(words, at + 1);
  const day = weekdayOf(what);
  if (day !== null) {
    if (which === 'this') return { ...coming(ctx, day), len: 2 };
    const next = parseDate(`next ${what ?? ''}`, { today: ctx.today, locale: 'en', weekStart: ctx.weekStart });
    return next ? { len: 2, date: next } : null;
  }
  if (what === 'weekend') {
    const saturday = coming(ctx, 6).date;
    return { len: 2, date: which === 'next' ? addDays(saturday, 7) : saturday };
  }
  if (which !== 'next') return null;
  if (what === 'week') return { len: 2, date: addDays(startOfWeek(ctx.today, ctx.weekStart), 7) };
  if (what === 'month') return { len: 2, date: addMonths({ ...ctx.today, day: 1 }, 1) };
  return null;
}

/** "the 3rd of march"; "the 15th" (the next 15th) only after a lead word ("on the 15th"). */
function theDay(words: Words, at: number, ctx: Ctx, lead: boolean): DateRead | null {
  if (wordAt(words, at) !== 'the') return null;
  const word = wordAt(words, at + 1);
  if (!word || !/^\d{1,2}(?:st|nd|rd|th)$/.test(word)) return null;
  const dated = dayAndMonth(words, at + 1, ctx);
  if (dated) return { ...dated, len: dated.len + 1 };
  if (!lead) return null;
  const day = Number(/^\d+/.exec(word)?.[0] ?? '0');
  if (day < 1 || day > 31) return null;
  let month = { year: ctx.today.year, month: ctx.today.month, day: 1 };
  if (day < ctx.today.day) month = addMonths(month, 1);
  for (let step = 0; step < 12 && day > daysInMonth(month.year, month.month); step++) month = addMonths(month, 1);
  return { len: 2, date: { ...month, day } };
}

/** "9 dec", "9th of december 2027", "dec 9", "december 9th 2027". */
function dayAndMonth(words: Words, at: number, ctx: Ctx): DateRead | null {
  const first = wordAt(words, at);
  const dayFirst = first !== undefined ? DAY_NUMBER.exec(first) : null;
  let len = 0;
  let day: number | null = null;
  let month: number | null = null;
  if (dayFirst) {
    const of = wordAt(words, at + 1) === 'of' ? 1 : 0;
    month = monthOf(wordAt(words, at + 1 + of));
    day = Number(dayFirst[1]);
    len = 2 + of;
  } else {
    month = monthOf(first);
    const second = wordAt(words, at + 1);
    const number = second !== undefined ? DAY_NUMBER.exec(second) : null;
    day = number ? Number(number[1]) : null;
    len = 2;
  }
  if (month === null || day === null) return null;
  const year = wordAt(words, at + len);
  const withYear = year !== undefined && /^\d{4}$/.test(year);
  const text = [String(day), MONTHS[month - 1] ?? '', withYear ? year : ''].filter(Boolean).join(' ');
  const date = parseDate(text, { today: ctx.today, locale: 'en' });
  return date ? { len: len + (withYear ? 1 : 0), date } : null;
}

/** 12/1 (in the locale's order), 2026-12-30; 24.12 and small fractions (1/2, 3/4) only after a lead word. */
function numericDate(word: string, ctx: Ctx, lead: boolean): DateRead | null {
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(word)) {
    const date = parseDate(word, { today: ctx.today, locale: ctx.locale });
    return date ? { len: 1, date } : null;
  }
  const slash = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/.exec(word);
  const dot = lead ? /^\d{1,2}\.\d{1,2}(?:\.(?:\d{2}|\d{4}))?$/.test(word) : false;
  if (!slash && !dot) return null;
  if (slash && !lead && !slash[3]) {
    const [a, b] = [Number(slash[1]), Number(slash[2])];
    if (a < b && b <= 8) return null;
  }
  const date = parseDate(word, { today: ctx.today, locale: ctx.locale });
  return date ? { len: 1, date } : null;
}

const WORD_DAYS: Readonly<Record<string, number>> = { today: 0, tomorrow: 1, tmrw: 1, tmr: 1 };

function readDate(words: Words, at: number, ctx: Ctx, lead: boolean): DateRead | null {
  const word = wordAt(words, at);
  if (word === undefined) return null;
  if (Object.hasOwn(WORD_DAYS, word)) return { len: 1, date: addDays(ctx.today, WORD_DAYS[word] ?? 0) };
  if (word === 'tonight') return { len: 1, date: ctx.today, time: DAYPARTS['night'] ?? { hour: 20, minute: 0 } };
  if (word === 'eod') return { len: 1, date: ctx.today, time: { hour: 17, minute: 0 } };
  if (word === 'eow') return { len: 1, date: endOfWeek(ctx) };
  if (word === 'eom') return { len: 1, date: { ...ctx.today, day: daysInMonth(ctx.today.year, ctx.today.month) } };
  if (word === 'weekend' && lead) return { len: 1, date: coming(ctx, 6).date };
  if (word === 'in') return relative(words, at, ctx);
  const day = weekdayOf(word);
  if (day !== null) return { ...coming(ctx, day), weak: WEAK_DAYS.has(word) };
  return endOf(words, at, ctx) ?? nextOrThis(words, at, ctx) ?? theDay(words, at, ctx, lead) ?? dayAndMonth(words, at, ctx) ?? numericDate(word, ctx, lead);
}

/** A bare hour after "at": 1–7 are in the afternoon. */
function atHour(hour: number): number {
  return hour >= 1 && hour <= 7 ? hour + 12 : hour;
}

function clockTime(word: string, meridiem: string | undefined, bare: boolean): PlainTime | null {
  if (meridiem !== undefined) {
    const mark = meridiem.replace(/\./g, '');
    if (mark !== 'am' && mark !== 'pm') return null;
    return /^\d{1,2}(?::\d{2})?$/.test(word) ? parseTime(`${word}${mark}`) : null;
  }
  if (/^\d{1,2}(?::\d{2})?(?:am|pm)$/.test(word) || /^\d{1,2}:\d{2}$/.test(word) || /^\d{1,2}h\d{2}$/.test(word)) return parseTime(word);
  if (bare && /^\d{1,2}(?::\d{2})?$/.test(word)) {
    const time = parseTime(word);
    return time ? { hour: atHour(time.hour), minute: time.minute } : null;
  }
  return null;
}

const NAMED_TIMES: Readonly<Record<string, PlainTime>> = { noon: { hour: 12, minute: 0 }, midday: { hour: 12, minute: 0 }, midnight: { hour: 0, minute: 0 } };

function readTime(words: Words, at: number): TimeRead | null {
  const lead = wordAt(words, at) === 'at' ? 1 : 0;
  const word = wordAt(words, at + lead);
  if (word === undefined) return null;
  if (Object.hasOwn(NAMED_TIMES, word)) return { len: lead + 1, time: NAMED_TIMES[word] ?? { hour: 12, minute: 0 } };
  const next = wordAt(words, at + lead + 1);
  const meridiem = next !== undefined && /^[ap]\.?m\.?$/.test(next) ? next : undefined;
  if (meridiem !== undefined) {
    const time = clockTime(word, meridiem, false);
    if (time) return { len: lead + 2, time };
  }
  const time = clockTime(word, undefined, lead === 1);
  return time ? { len: lead + 1, time } : null;
}

function readDaypart(words: Words, at: number): TimeRead | null {
  const the = wordAt(words, at) === 'in' && wordAt(words, at + 1) === 'the' ? 2 : 0;
  const word = wordAt(words, at + the);
  return word !== undefined && Object.hasOwn(DAYPARTS, word) ? { len: the + 1, time: DAYPARTS[word] ?? { hour: 9, minute: 0 } } : null;
}

interface WhenRead {
  readonly len: number;
  readonly date: PlainDate;
  readonly time: PlainTime | null;
  /** Only a time was given (its day is today or tomorrow, or a repeat's first day). */
  readonly timeOnly?: boolean;
}

/** A time after a day ("fri 5pm", "fri in the morning"), unless the day came with one. */
function timeAfter(words: Words, at: number, day: DateRead): { readonly len: number; readonly time: PlainTime | null } {
  if (day.time) return { len: day.len, time: day.time };
  const later = readTime(words, at + day.len) ?? readDaypart(words, at + day.len);
  return later ? { len: day.len + later.len, time: later.time } : { len: day.len, time: null };
}

/** A weekday that is today, at a time already gone, means next week's. */
function notPassed(date: PlainDate, today: boolean | undefined, time: PlainTime | null, ctx: Ctx): PlainDate {
  return today === true && time !== null && minutesOf(time) <= ctx.minutes ? addDays(date, 7) : date;
}

/** A day and/or a time from `at`: "fri 5pm", "tomorrow at noon", "5pm tomorrow", "noon". */
function readWhen(words: Words, at: number, ctx: Ctx, lead: boolean): WhenRead | null {
  const day = readDate(words, at, ctx, lead);
  if (day) {
    const { len, time } = timeAfter(words, at, day);
    if (day.weak && !lead && !time) return null;
    return { len, date: notPassed(day.date, day.today, time, ctx), time };
  }
  const time = readTime(words, at);
  if (!time) return null;
  const after = readDate(words, at + time.len, ctx, true);
  if (after && !after.time) return { len: time.len + after.len, date: notPassed(after.date, after.today, time.time, ctx), time: time.time };
  // A time alone: today, or tomorrow once it has passed.
  return { len: time.len, date: minutesOf(time.time) > ctx.minutes ? ctx.today : addDays(ctx.today, 1), time: time.time, timeOnly: true };
}

// ------------------------------------------------------------------- repeats

interface RepeatRead {
  readonly len: number;
  readonly rule: string;
}

const ONE: { readonly interval: number; readonly days: readonly DayCode[]; readonly nth: number | null; readonly monthDay: number | null } = { interval: 1, days: [], nth: null, monthDay: null };
const rule = (freq: Freq, extra: Partial<typeof ONE> = {}): string => ruleText({ freq, ...ONE, ...extra });

const SIMPLE_REPEATS: Readonly<Record<string, string>> = {
  daily: rule('DAILY'),
  weekly: rule('WEEKLY'),
  monthly: rule('MONTHLY'),
  yearly: rule('YEARLY'),
  annually: rule('YEARLY'),
  biweekly: rule('WEEKLY', { interval: 2 }),
  fortnightly: rule('WEEKLY', { interval: 2 }),
  weekdays: rule('WEEKLY', { days: WEEKDAYS }),
};

const UNIT_FREQ: Readonly<Record<string, Freq>> = { day: 'DAILY', days: 'DAILY', week: 'WEEKLY', weeks: 'WEEKLY', month: 'MONTHLY', months: 'MONTHLY', year: 'YEARLY', years: 'YEARLY' };

const code = (day: number): DayCode => DAY_CODES[day] ?? 'MO';

/** "mon/wed" or "mondays": the weekdays one word names, or null. */
function weekdaysIn(word: string): number[] | null {
  const found: number[] = [];
  for (const part of word.split('/')) {
    const day = weekdayOf(part) ?? pluralWeekday(part);
    if (day === null) return null;
    found.push(day);
  }
  return found;
}

/** "mon and thu", "mon, wed and fri", "mon/wed": weekdays from `at`, with how many words they took. */
function dayList(words: Words, at: number): { readonly days: DayCode[]; readonly len: number } | null {
  const days: DayCode[] = [];
  let len = 0;
  for (let index = at; index < words.length; index++) {
    const word = wordAt(words, index);
    if (word === undefined) break;
    const found = weekdaysIn(word);
    if (found) {
      for (const day of found) if (!days.includes(code(day))) days.push(code(day));
      len = index - at + 1;
      continue;
    }
    const joiner = word === 'and' || word === '&' || word === ',';
    if (!days.length || !joiner) break;
  }
  return days.length ? { days, len } : null;
}

const WORKDAYS = new Set(['weekday', 'weekdays', 'workday', 'workdays']);

/** "every day", "every weekday", "every weekend", "every other week", "every 3 days". */
function everyUnit(word: string, unit: string | undefined): RepeatRead | null {
  if (Object.hasOwn(UNIT_FREQ, word) && !word.endsWith('s')) return { len: 1, rule: rule(UNIT_FREQ[word] ?? 'DAILY') };
  if (WORKDAYS.has(word)) return { len: 1, rule: SIMPLE_REPEATS['weekdays'] ?? '' };
  if (word === 'weekend') return { len: 1, rule: rule('WEEKLY', { days: ['SA', 'SU'] }) };
  if (unit === undefined || !Object.hasOwn(UNIT_FREQ, unit)) return null;
  let interval = 0;
  if (word === 'other') interval = 2;
  else if (/^\d{1,2}$/.test(word)) interval = Number(word);
  return interval >= 1 ? { len: 2, rule: rule(UNIT_FREQ[unit] ?? 'DAILY', { interval }) } : null;
}

/** "every 2nd tue (of the month)", "every last day", "every 15th". */
function everyInMonth(words: Words, at: number, word: string, unit: string | undefined): RepeatRead | null {
  const nth = Object.hasOwn(ORDINALS, word) ? ORDINALS[word] : undefined;
  const nthDay = weekdayOf(unit);
  if (nth !== undefined && nthDay !== null) {
    const tail = wordAt(words, at + 2) === 'of' && wordAt(words, at + 3) === 'the' && wordAt(words, at + 4) === 'month' ? 3 : 0;
    return { len: 2 + tail, rule: rule('MONTHLY', { days: [code(nthDay)], nth }) };
  }
  if (word === 'last' && unit === 'day') return { len: 2, rule: rule('MONTHLY', { monthDay: -1 }) };
  const monthDay = /^(\d{1,2})(?:st|nd|rd|th)$/.exec(word);
  const number = monthDay ? Number(monthDay[1]) : 0;
  return number >= 1 && number <= 31 ? { len: 1, rule: rule('MONTHLY', { monthDay: number }) } : null;
}

/** The words after "every". */
function everyWhat(words: Words, at: number): RepeatRead | null {
  const word = wordAt(words, at);
  if (word === undefined) return null;
  const unit = wordAt(words, at + 1);
  const found = everyUnit(word, unit) ?? everyInMonth(words, at, word, unit);
  if (found) return found;
  const list = dayList(words, at);
  return list ? { len: list.len, rule: rule('WEEKLY', { days: list.days }) } : null;
}

function readRepeat(words: Words, at: number): RepeatRead | null {
  const word = wordAt(words, at);
  if (word === undefined) return null;
  if (Object.hasOwn(SIMPLE_REPEATS, word)) return { len: 1, rule: SIMPLE_REPEATS[word] ?? '' };
  if (word === 'every') {
    const what = everyWhat(words, at + 1);
    return what ? { len: what.len + 1, rule: what.rule } : null;
  }
  if (word === 'on') {
    const next = wordAt(words, at + 1);
    if (next === 'weekdays') return { len: 2, rule: SIMPLE_REPEATS['weekdays'] ?? '' };
    const day = pluralWeekday(next);
    if (day !== null) {
      const list = dayList(words, at + 1);
      return { len: 1 + (list?.len ?? 1), rule: rule('WEEKLY', { days: list?.days ?? [code(day)] }) };
    }
  }
  return null;
}

// ------------------------------------------------------------------- signs

function findPerson(name: string, people: readonly CapturePerson[]): CapturePerson | null {
  const wanted = name.toLowerCase();
  const exact = people.find((person) => person.username.toLowerCase() === wanted);
  if (exact) return exact;
  const byFirst = people.filter((person) => (person.name ?? '').trim().split(/\s+/)[0]?.toLowerCase() === wanted);
  return byFirst.length === 1 ? (byFirst[0] ?? null) : null;
}

type Made = Omit<CapturePart, 'start' | 'end'>;
interface Found {
  readonly len: number;
  readonly parts: readonly Made[];
}

/** Due parts read from a time alone, which a repeat moves to its first day. */
const timeOnly = new WeakSet<object>();

function readSign(token: Token, people: readonly CapturePerson[]): Found | null {
  if (token.skip) return null;
  const { raw } = token;
  const person = /^@([\p{L}\p{N}._-]{1,64})$/u.exec(raw);
  if (person?.[1]) {
    const found = findPerson(person[1], people);
    return found ? { len: 1, parts: [{ kind: 'person', value: found.username, label: found.name?.trim() || found.username }] } : null;
  }
  const label = /^#([\p{L}\p{N}_-]{1,64})$/u.exec(raw);
  if (label?.[1] && !/^\d+$/.test(label[1])) return { len: 1, parts: [{ kind: 'label', value: label[1], label: `#${label[1]}` }] };
  const priority = /^!([a-z0-9]{1,8})$/.exec(token.word);
  const level = priority?.[1] !== undefined && Object.hasOwn(PRIORITIES, priority[1]) ? PRIORITIES[priority[1]] : undefined;
  if (level) return { len: 1, parts: [{ kind: 'priority', value: level, label: t(`planner.priority.${level}`) }] };
  return null;
}

// ------------------------------------------------------------------- labels and values

function dayLabel(date: PlainDate, ctx: Ctx): string {
  return formatDate(date, { weekday: 'short', day: 'numeric', month: 'short', ...(date.year !== ctx.today.year ? { year: 'numeric' } : {}) }, ctx.locale);
}

/** "Fri 26 Dec, 17:00", "Fri 26 Dec". */
function whenLabel(date: PlainDate, time: PlainTime | null, ctx: Ctx): string {
  const day = dayLabel(date, ctx);
  return time ? t('planner.capture.dayTime', { day, time: formatTime(time, ctx.locale) }) : day;
}

function whenValue(kind: 'due' | 'start', date: PlainDate, time: PlainTime | null, ctx: Ctx): When {
  const at = toInstant(date, time ?? (kind === 'due' ? { hour: 9, minute: 0 } : { hour: 0, minute: 0 }), ctx.zone);
  return { date: toISODate(date), time: time ? toISOTime(time) : null, at: new Date(at).toISOString() };
}

function whenPart(kind: 'due' | 'start', when: WhenRead, ctx: Ctx): Made {
  const label = whenLabel(when.date, when.time, ctx);
  const made: Made = { kind, value: whenValue(kind, when.date, when.time, ctx), label: kind === 'start' ? t('planner.capture.from', { when: label }) : label };
  if (when.timeOnly) timeOnly.add(made);
  return made;
}

// ------------------------------------------------------------------- matching

/** A start ("from mon"), and with "to fri" after it a due too. */
function readStart(words: Words, at: number, ctx: Ctx): Found | null {
  if (!START_LEADS.has(wordAt(words, at) ?? '')) return null;
  const when = readWhen(words, at + 1, ctx, true);
  if (!when) return null;
  const parts = [whenPart('start', when, ctx)];
  let len = 1 + when.len;
  const range = wordAt(words, at + len);
  if (range !== undefined && RANGE_WORDS.has(range)) {
    const read = readWhen(words, at + len + 1, ctx, true);
    if (read) {
      // "from fri to mon": the Monday after.
      const before = compareDates(read.date, when.date) < 0 && daysBetween(read.date, when.date) < 7;
      const until = before ? { ...read, date: addDays(read.date, 7) } : read;
      parts.push(whenPart('due', until, ctx));
      len += 1 + read.len;
    }
  }
  return { len, parts };
}

function readDue(words: Words, at: number, ctx: Ctx): Found | null {
  let leads = 0;
  while (leads < 2 && DUE_LEADS.has(wordAt(words, at + leads) ?? '')) leads += 1;
  const when = readWhen(words, at + leads, ctx, leads > 0);
  return when ? { len: leads + when.len, parts: [whenPart('due', when, ctx)] } : null;
}

function longest(...found: readonly (Found | null)[]): Found | null {
  let best: Found | null = null;
  for (const entry of found) if (entry && (!best || entry.len > best.len)) best = entry;
  return best;
}

function contextOf(options: CaptureOptions): Ctx {
  const locale = options.locale ?? formatLocale();
  const { date, time } = zonedParts(options.now, options.zone);
  return { today: date, minutes: minutesOf(time), now: options.now, zone: options.zone, locale, weekStart: options.weekStart ?? weekStartFor(locale) };
}

/** How a part is remembered when its chip's ✕ keeps it as words. */
export function partKey(text: string, part: Pick<CapturePart, 'kind' | 'start' | 'end'>): string {
  return `${part.kind}:${text.slice(part.start, part.end).toLowerCase()}`;
}

const SINGLE: ReadonlySet<CaptureKind> = new Set(['due', 'start', 'repeat', 'priority']);

type RepeatPart = Extract<CapturePart, { kind: 'repeat' }>;
type WhenPart = Extract<CapturePart, { kind: 'due' | 'start' }>;
const isRepeat = (part: CapturePart): part is RepeatPart => part.kind === 'repeat';
const isWhen =
  (kind: 'due' | 'start') =>
  (part: CapturePart): part is WhenPart =>
    part.kind === kind;

/** Whether a part may join the ones found so far: one due, start, repeat and priority; each person and label once. */
function fits(parts: readonly CapturePart[], next: Made): boolean {
  if (SINGLE.has(next.kind)) return !parts.some((part) => part.kind === next.kind);
  return !parts.some((part) => part.kind === next.kind && part.value === next.value);
}

function readRepeatPart(words: Words, at: number, ctx: Ctx): Found | null {
  const found = readRepeat(words, at);
  return found ? { len: found.len, parts: [{ kind: 'repeat', value: { rule: found.rule, first: '' }, label: describeRule(found.rule, ctx.locale) }] } : null;
}

/** Where each part sits: one part takes all the words; a start and a due ("from mon to fri") split at the range word. */
function placed(found: Found, words: Words, at: number): CapturePart[] {
  const first = words[at];
  const last = words[at + found.len - 1];
  const [one, two] = found.parts;
  if (!first || !last || !one) return [];
  if (!two) return [{ ...one, start: first.start, end: last.end } as CapturePart];
  const range = words.slice(at, at + found.len).findIndex((token, index) => index > 0 && RANGE_WORDS.has(token.word));
  const split = words[at + range];
  const before = words[at + range - 1];
  if (range < 0 || !split || !before) return [];
  return [{ ...one, start: first.start, end: before.end } as CapturePart, { ...two, start: split.start, end: last.end } as CapturePart];
}

/** Read the parts of a line. */
export function capture(text: string, options: CaptureOptions): Capture {
  const ctx = contextOf(options);
  const keep = new Set(options.keep ?? []);
  const words = tokenize(text);
  const people = options.people ?? [];
  const parts: CapturePart[] = [];
  const moved = new WeakSet<object>();
  let at = 0;
  while (at < words.length) {
    const token = words[at];
    if (!token) break;
    const found = longest(readSign(token, people), readRepeatPart(words, at, ctx), readStart(words, at, ctx), readDue(words, at, ctx));
    if (!found) {
      at += 1;
      continue;
    }
    // Kept words stay words, all of them (a part of them isn't read again).
    for (const [index, part] of placed(found, words, at).entries()) {
      const made = found.parts[index];
      if (keep.has(partKey(text, part)) || !fits(parts, part)) continue;
      if (made && timeOnly.has(made)) moved.add(part);
      parts.push(part);
    }
    at += found.len;
  }
  const settled = settleRepeat(parts, moved, ctx);
  return { text: rest(text, settled), parts: settled };
}

/**
 * A repeat names the task's first day. With a due day, that is it; a due that
 * was only a time ("every monday at 9") moves to the rule's first day; with no
 * due, the rule's first day from today is the due day, which the repeat's chip
 * says ("Every Monday, starting Mon 29 Dec").
 */
function settleRepeat(parts: readonly CapturePart[], moved: WeakSet<object>, ctx: Ctx): CapturePart[] {
  const repeat = parts.find(isRepeat);
  if (!repeat) return [...parts];
  const body = repeat.value.rule;
  const due = parts.find(isWhen('due'));
  const firstFrom = (time: string | null) => {
    const passed = time !== null && Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) <= ctx.minutes;
    const today = firstDay(body, ctx.today);
    return passed && today.year === ctx.today.year && today.month === ctx.today.month && today.day === ctx.today.day ? firstDay(body, addDays(ctx.today, 1)) : today;
  };
  return parts.map((part): CapturePart => {
    if (part.kind === 'due' && moved.has(part)) {
      const day = firstFrom(part.value.time);
      const [hour = 9, minute = 0] = (part.value.time ?? '09:00').split(':').map(Number);
      const time = { hour, minute };
      return { ...part, value: whenValue('due', day, time, ctx), label: whenLabel(day, time, ctx) };
    }
    if (part.kind !== 'repeat') return part;
    if (due && !moved.has(due)) return { ...part, value: { rule: body, first: due.value.date } };
    const day = firstFrom(due?.value.time ?? null);
    const label = due ? part.label : t('planner.capture.repeatFrom', { rule: part.label, when: dayLabel(day, ctx) });
    return { ...part, value: { rule: body, first: toISODate(day) }, label };
  });
}

/** The text without the parts' words: spaces closed up, punctuation kept where it belongs. */
export function rest(text: string, parts: readonly Pick<CapturePart, 'start' | 'end'>[]): string {
  let out = '';
  let at = 0;
  for (const part of [...parts].sort((a, b) => a.start - b.start)) {
    out += text.slice(at, part.start);
    at = Math.max(at, part.end);
  }
  out += text.slice(at);
  const tidy = out
    .replace(/[ \t]+/g, ' ')
    .replace(/\( ?\)|\[ ?\]/g, '')
    .replace(/ {2,}/g, ' ')
    .replace(/ ([,.;:!?)])/g, '$1')
    .replace(/\( /g, '(');
  const lines = tidy.split('\n').map((line) => trimEnd(trimStart(line, MARKS), SPACE));
  return trimEnd(lines.join('\n'), MARKS).trim();
}

/** What is left over at the edges once words are taken out ("tomorrow, call ben" → ", call ben"). */
const MARKS = new Set(' ,;:-–');
const SPACE = new Set(' ');

function trimStart(text: string, marks: ReadonlySet<string>): string {
  let at = 0;
  while (at < text.length && marks.has(text.charAt(at))) at++;
  return text.slice(at);
}

function trimEnd(text: string, marks: ReadonlySet<string>): string {
  let end = text.length;
  while (end > 0 && marks.has(text.charAt(end - 1))) end--;
  return text.slice(0, end);
}

// ------------------------------------------------------------------- applying

export interface CapturedFields {
  /** With a time: that instant and no dueDate; a day only: 09:00 that day and the day. */
  dueAt?: string;
  dueDate?: string | null;
  startAt?: string;
  repeat?: string;
  assignees?: string[];
  priority?: TaskPriority;
  labels?: string[];
}

/** The task fields the parts set (a repeat without a due day gives its first day as the due day). */
export function captureFields(parts: readonly CapturePart[], zone: string): CapturedFields {
  const out: CapturedFields = {};
  for (const part of parts) {
    if (part.kind === 'due') {
      out.dueAt = part.value.at;
      out.dueDate = part.value.time ? null : part.value.date;
    } else if (part.kind === 'start') out.startAt = part.value.at;
    else if (part.kind === 'repeat') out.repeat = part.value.rule;
    else if (part.kind === 'person') out.assignees = [...(out.assignees ?? []), part.value];
    else if (part.kind === 'priority') out.priority = part.value;
    else if (part.kind === 'label') out.labels = [...(out.labels ?? []), part.value];
  }
  const repeat = parts.find(isRepeat);
  if (repeat && out.dueAt === undefined) {
    const [year = 0, month = 1, day = 1] = repeat.value.first.split('-').map(Number);
    out.dueAt = new Date(toInstant({ year, month, day }, { hour: 9, minute: 0 }, zone)).toISOString();
    out.dueDate = repeat.value.first;
  }
  return out;
}
