// Natural-language task entry (docs/planner-api.md §10, docs/planner-release.md C):
// "call vendor fri 5pm @ben !high #work" reads as a due time, a person, a
// priority and a tag, each with where it is in the text and how to say it
// ("Fri 26 Dec, 17:00"). The screens show each part as a chip while the line
// is typed; Enter moves them into the task's fields and leaves the rest of the
// text (captureFields, rest). Pure, so the calendar and chat can use it too.
//
// What is read, in English (dates build on lib/time parseDate and parseTime):
//   due     today, tomorrow, day after tomorrow, tonight, this morning, this
//           afternoon, this evening, fri, next fri, this fri, 9 dec, dec 9th,
//           12/1 (in the locale's order), 2026-12-30, on 25th, on the 1st,
//           first monday of january, last fri of march, 2nd tue of next month,
//           next month on the 10th, the 10th of next month, in 3 days, in 2
//           weeks, in 2 hours, in half an hour, in an hour and a half, end of
//           week, end of next week, end of month, this week, next week, early
//           next week, mid next week, next month, this weekend, and a time:
//           5pm, 5:30 pm, 17:00, at 5, noon, midnight, morning, evening ("fri
//           5pm", "tomorrow at noon", "5pm tomorrow", "tonight 8pm", "fri
//           evening at 7"). "by", "due", "on", "before", "until" in front
//           belong to it.
//   start   from mon, starting 9 dec; "from mon to fri" is a start and a due.
//   repeat  daily, weekly, monthly, quarterly, yearly, every day, every
//           weekday, every 2 weeks, every other week, every monday, every mon
//           and thu, every last fri, every first monday, every 15th, every last
//           day of the month, on mondays, weekly on tuesdays, every 2 weeks on
//           friday, every 14 feb (yearly), and an end after it, past its time
//           or day too: until jan 31, till end of month, through fri, ending
//           jan 5, for 2 weeks, for 10 days ("every day at 9am until jan 31").
//           "until jan 31" without a repeat is a due.
//   remind  remind me 30m before, remind 2 hours before, remind me 1 day before
//           (before the due; without one they stay words), remind me at 4pm,
//           remind me tomorrow at 9 (when the line has a due of its own; else
//           that is the due, and the reminder is at it), and "remind me to …"
//           in front ("remind me to call ben tomorrow at 9").
//   person  @ben (one of the people given: username, or a first name).
//   priority !urgent !high !normal !low (or !1 … !4, p1 … p4).
//   label   #errands
//
// What is not, so ordinary words stay words: a month alone ("Ask May about
// it", "march"), "sat", "sun" and "wed" alone ("sat down"), "tom" and "now",
// bare numbers ("buy 15 eggs"), small fractions ("1/2 cup"), a.m./p.m. without
// a number, "p1" inside a word, references and links ($$list, https://…),
// e-mail addresses.
//
// Choices where English is ambiguous: a weekday names the coming one, today
// included ("fri" on a Friday is today, unless the time given has passed);
// "next fri" is the Friday of next week (as the date fields read it); weeks
// start on Monday whatever the locale, so "next week" is next Monday, "mid
// next week" its Wednesday and "end of next week" its Friday; "end of week"
// and "this week" are the coming Friday; a bare hour after "at" from 1 to 7 is
// in the afternoon ("at 5" is 17:00), and after "tonight" or "evening" every
// bare hour is ("tonight at 8" is 20:00); a time without a day is today, or
// tomorrow once it has passed; a repeat starts on the day its words name
// ("every 14 feb"), else its start day ("starting tomorrow every day"), else
// today; a reminder's time without a day is on the due day (the day before,
// when that is after the due).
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
  fromISODate,
  isValidDate,
  minutesOf,
  parseDate,
  parseTime,
  sameDate,
  startOfWeek,
  toInstant,
  toISODate,
  toISOTime,
  weekStartFor,
  zonedParts,
} from '@lib/time';
import type { DayCode, Freq, Rule } from './repeat';
import { DAY_CODES, describeRule, firstDay, nthWeekday, readRule, ruleText, untilEndOf, WEEKDAYS } from './repeat';
import type { TaskPriority } from './types';

export type CaptureKind = 'due' | 'start' | 'repeat' | 'remind' | 'person' | 'priority' | 'label';

export interface When {
  /** 'YYYY-MM-DD'. */
  readonly date: string;
  /** 'HH:MM', or null for a day without a time. */
  readonly time: string | null;
  /** The instant: that time on that day, else 09:00 (due) or 00:00 (start), in the zone. A reminder always has a time. */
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
  | (Span & { readonly kind: 'due' | 'start' | 'remind'; readonly value: When })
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
/** After a repeat, maybe past its time: its last day ("every day at 9am until jan 31", "ending fri"). */
const END_WORDS: ReadonlySet<string> = new Set(['until', 'till', 'til', 'through', 'thru', 'ending']);
const DAYPARTS: Readonly<Record<string, PlainTime>> = {
  morning: { hour: 9, minute: 0 },
  afternoon: { hour: 15, minute: 0 },
  evening: { hour: 18, minute: 0 },
  night: { hour: 20, minute: 0 },
};
/** Parts of the day after which a bare hour is after noon ("tonight at 8" is 20:00). */
const LATE_PARTS: ReadonlySet<string> = new Set(['evening', 'night']);
const ORDINALS: Readonly<Record<string, number>> = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, last: -1 };
const PRIORITIES: Readonly<Record<string, TaskPriority>> = { urgent: 'urgent', high: 'high', normal: 'normal', medium: 'normal', low: 'low', '1': 'urgent', '2': 'high', '3': 'normal', '4': 'low' };
const TOMORROW: ReadonlySet<string> = new Set(['tomorrow', 'tmrw', 'tmr']);

function daypartOf(word: string | undefined): PlainTime | null {
  return word !== undefined && Object.hasOwn(DAYPARTS, word) ? (DAYPARTS[word] ?? null) : null;
}

function weekdayOf(word: string | undefined): number | null {
  return word !== undefined && Object.hasOwn(WEEKDAY_WORDS, word) ? (WEEKDAY_WORDS[word] ?? null) : null;
}

const code = (day: number): DayCode => DAY_CODES[day] ?? 'MO';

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

/** Words after "2nd" that make it something other than a day ("on the 2nd floor"). */
const NOT_A_DAY: ReadonlySet<string> = new Set(['floor', 'place', 'try', 'attempt', 'round', 'time', 'page', 'row', 'line', 'step', 'edition', 'grade', 'street', 'avenue', 'level', 'stage', 'gen', 'generation', 'century', 'draft', 'version', 'part', 'chapter', 'person', 'one']);

/** "25th" (with its ending): 25, or null. */
function ordinalNumber(word: string | undefined): number | null {
  const match = word === undefined ? null : /^(\d{1,2})(?:st|nd|rd|th)$/.exec(word);
  const day = match ? Number(match[1]) : 0;
  return day >= 1 && day <= 31 ? day : null;
}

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
  /** Its time is a part of the day ("tonight"), which a clock time after it says closer ("tonight 8pm"). */
  readonly daypart?: string;
}

interface TimeRead {
  readonly len: number;
  readonly time: PlainTime;
  /** Said with am/pm or by name ("noon"): a part of the day doesn't move it. */
  readonly exact?: boolean;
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

/** Monday of next week: weeks start on Monday here, whatever the locale (people mean Monday). */
function nextMonday(ctx: Ctx): PlainDate {
  return addDays(startOfWeek(ctx.today, 1), 7);
}

const lastOfMonth = (date: PlainDate): PlainDate => ({ ...date, day: daysInMonth(date.year, date.month) });
const nextMonthStart = (ctx: Ctx): PlainDate => addMonths({ ...ctx.today, day: 1 }, 1);
const onDate = (date: PlainDate | null, len: number): DateRead | null => (date ? { len, date } : null);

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

/** `minutes` from now, `len` words. */
function later(ctx: Ctx, minutes: number, len: number): DateRead {
  const { date, time } = zonedParts(ctx.now + minutes * 60_000, ctx.zone);
  return { len, date, time };
}

const isHour = (word: string | undefined): boolean => word !== undefined && unitOf(word) === 'h';
/** "and a half" from `at`. */
const andAHalf = (words: Words, at: number): boolean => wordAt(words, at) === 'and' && wordAt(words, at + 1) === 'a' && wordAt(words, at + 2) === 'half';

/** "half an hour", "a half hour" (after "in"): how many words. */
function halfHour(words: Words, at: number): number {
  const [one, two] = [wordAt(words, at), wordAt(words, at + 1)];
  const half = (one === 'half' && (two === 'an' || two === 'a')) || ((one === 'a' || one === 'an') && two === 'half');
  return half && isHour(wordAt(words, at + 2)) ? 3 : 0;
}

/** "in 3 days", "in 2 hours", "in half an hour", "in an hour and a half", "in 2 and a half hours". */
function relative(words: Words, at: number, ctx: Ctx): DateRead | null {
  const half = halfHour(words, at + 1);
  if (half) return later(ctx, 30, 1 + half);
  const amountWord = wordAt(words, at + 1);
  if (!amountWord) return null;
  const amount = amountOf(amountWord);
  if (amount === null) return null;
  if (andAHalf(words, at + 2) && isHour(wordAt(words, at + 5))) return later(ctx, amount * 60 + 30, 6);
  const unit = wordAt(words, at + 2);
  const kind = unit === undefined ? null : unitOf(unit);
  if (!kind) return null;
  if (kind === 'h') return andAHalf(words, at + 3) ? later(ctx, amount * 60 + 30, 6) : later(ctx, amount * 60, 3);
  if (kind === 'min') return later(ctx, amount, 3);
  if (kind === 'm' || kind === 'y') return { len: 3, date: addMonths(ctx.today, amount * (kind === 'y' ? 12 : 1)) };
  return { len: 3, date: addDays(ctx.today, amount * (kind === 'w' ? 7 : 1)) };
}

/** "end of week", "end of the month", "end of next week", "the end of this month", "end of day". */
function endOf(words: Words, at: number, ctx: Ctx): DateRead | null {
  const the = wordAt(words, at) === 'the' ? 1 : 0;
  if (wordAt(words, at + the) !== 'end' || wordAt(words, at + the + 1) !== 'of') return null;
  const which = wordAt(words, at + the + 2);
  const step = which === 'the' || which === 'this' || which === 'next' ? 1 : 0;
  const what = wordAt(words, at + the + 2 + step);
  const len = the + 3 + step;
  const next = which === 'next';
  if (what === 'week') return { len, date: next ? addDays(nextMonday(ctx), 4) : endOfWeek(ctx) };
  if (what === 'month') return { len, date: lastOfMonth(next ? nextMonthStart(ctx) : ctx.today) };
  if (what === 'day' && !next) return { len, date: ctx.today, time: { hour: 17, minute: 0 } };
  return null;
}

/** "on the 10th", "on 10th", "the 10th" after "next month": that day of `month`, `len` words before. */
function onDayOf(words: Words, at: number, month: PlainDate, len: number): DateRead | null {
  const on = wordAt(words, at) === 'on' ? 1 : 0;
  const the = wordAt(words, at + on) === 'the' ? 1 : 0;
  const day = ordinalNumber(wordAt(words, at + on + the));
  if (day === null || !isValidDate(month.year, month.month, day)) return null;
  return { len: len + on + the + 1, date: { ...month, day } };
}

/** "this week" (its Friday, as "end of week"), "this morning", "this afternoon", "this evening" (today then). */
function thisPart(what: string | undefined, ctx: Ctx): DateRead | null {
  if (what === 'week') return { len: 2, date: endOfWeek(ctx) };
  const time = what === 'night' ? null : daypartOf(what);
  return time ? { len: 2, date: ctx.today, time, daypart: what } : null;
}

/** "next fri", "this fri", "this week", "next week", "next month", "next month on the 10th", "this weekend", "this evening". */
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
  if (which === 'this') return thisPart(what, ctx);
  if (what === 'week') return { len: 2, date: nextMonday(ctx) };
  if (what === 'month') return onDayOf(words, at + 2, nextMonthStart(ctx), 2) ?? { len: 2, date: nextMonthStart(ctx) };
  return null;
}

/**
 * "the 3rd of march", "the 10th of next month"; "the 15th" and "25th" (the
 * next one: this month's, or next month's once it has passed) only after a
 * lead word ("on the 15th", "on 25th").
 */
function ordinalDay(words: Words, at: number, ctx: Ctx, lead: boolean): DateRead | null {
  const the = wordAt(words, at) === 'the' ? 1 : 0;
  const day = ordinalNumber(wordAt(words, at + the));
  if (day === null) return null;
  const dated = dayAndMonth(words, at + the, ctx);
  if (dated) return { ...dated, len: dated.len + the };
  if (wordAt(words, at + the + 1) === 'of' && wordAt(words, at + the + 2) === 'next' && wordAt(words, at + the + 3) === 'month') {
    const month = nextMonthStart(ctx);
    return isValidDate(month.year, month.month, day) ? { len: the + 4, date: { ...month, day } } : null;
  }
  if (!lead || NOT_A_DAY.has(wordAt(words, at + the + 1) ?? '')) return null;
  let month = { year: ctx.today.year, month: ctx.today.month, day: 1 };
  if (day < ctx.today.day) month = addMonths(month, 1);
  for (let step = 0; step < 12 && day > daysInMonth(month.year, month.month); step++) month = addMonths(month, 1);
  return { len: the + 1, date: { ...month, day } };
}

/** The first of `candidate(0)`, `candidate(1)`, `candidate(2)` that isn't before today. */
function upcoming(ctx: Ctx, candidate: (step: number) => PlainDate | null): PlainDate | null {
  for (let step = 0; step < 3; step++) {
    const date = candidate(step);
    if (date && compareDates(date, ctx.today) >= 0) return date;
  }
  return null;
}

/** "first monday of january" (the coming one), "last fri of march 2027", "2nd tue of next month", "first monday of the month". */
function nthOf(words: Words, at: number, ctx: Ctx): DateRead | null {
  const word = wordAt(words, at);
  const nth = word !== undefined && Object.hasOwn(ORDINALS, word) ? ORDINALS[word] : undefined;
  const day = weekdayOf(wordAt(words, at + 1));
  if (nth === undefined || day === null || wordAt(words, at + 2) !== 'of') return null;
  const target = code(day);
  const what = wordAt(words, at + 3);
  const month = monthOf(what);
  if (month !== null) {
    const year = wordAt(words, at + 4);
    if (year !== undefined && /^\d{4}$/.test(year)) return onDate(nthWeekday(Number(year), month, target, nth), 5);
    return onDate(
      upcoming(ctx, (step) => nthWeekday(ctx.today.year + step, month, target, nth)),
      4,
    );
  }
  if (wordAt(words, at + 4) !== 'month') return null;
  if (what === 'next') {
    const next = nextMonthStart(ctx);
    return onDate(nthWeekday(next.year, next.month, target, nth), 5);
  }
  if (what !== 'the' && what !== 'this') return null;
  return onDate(
    upcoming(ctx, (step) => {
      const one = addMonths({ ...ctx.today, day: 1 }, step);
      return nthWeekday(one.year, one.month, target, nth);
    }),
    5,
  );
}

/** "day after tomorrow", "the day after tomorrow". */
function dayAfter(words: Words, at: number, ctx: Ctx): DateRead | null {
  const the = wordAt(words, at) === 'the' ? 1 : 0;
  if (wordAt(words, at + the) !== 'day' || wordAt(words, at + the + 1) !== 'after' || !TOMORROW.has(wordAt(words, at + the + 2) ?? '')) return null;
  return { len: the + 3, date: addDays(ctx.today, 2) };
}

/** Days into next week: "early next week" is its Monday, "mid next week" its Wednesday. */
const WEEK_PARTS: Readonly<Record<string, number>> = { early: 0, mid: 2 };

function partOfNextWeek(words: Words, at: number, ctx: Ctx): DateRead | null {
  const word = wordAt(words, at);
  if (word === undefined || !Object.hasOwn(WEEK_PARTS, word) || wordAt(words, at + 1) !== 'next' || wordAt(words, at + 2) !== 'week') return null;
  return { len: 3, date: addDays(nextMonday(ctx), WEEK_PARTS[word] ?? 0) };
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
  if (word === 'tonight') return { len: 1, date: ctx.today, time: DAYPARTS['night'] ?? { hour: 20, minute: 0 }, daypart: 'night' };
  if (word === 'eod') return { len: 1, date: ctx.today, time: { hour: 17, minute: 0 } };
  if (word === 'eow') return { len: 1, date: endOfWeek(ctx) };
  if (word === 'eom') return { len: 1, date: { ...ctx.today, day: daysInMonth(ctx.today.year, ctx.today.month) } };
  if (word === 'weekend' && lead) return { len: 1, date: coming(ctx, 6).date };
  if (word === 'in') return relative(words, at, ctx);
  const day = weekdayOf(word);
  if (day !== null) return { ...coming(ctx, day), weak: WEAK_DAYS.has(word) };
  return (
    dayAfter(words, at, ctx) ??
    partOfNextWeek(words, at, ctx) ??
    nthOf(words, at, ctx) ??
    endOf(words, at, ctx) ??
    nextOrThis(words, at, ctx) ??
    ordinalDay(words, at, ctx, lead) ??
    dayAndMonth(words, at, ctx) ??
    numericDate(word, ctx, lead)
  );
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
  if (Object.hasOwn(NAMED_TIMES, word)) return { len: lead + 1, time: NAMED_TIMES[word] ?? { hour: 12, minute: 0 }, exact: true };
  const next = wordAt(words, at + lead + 1);
  const meridiem = next !== undefined && /^[ap]\.?m\.?$/.test(next) ? next : undefined;
  if (meridiem !== undefined) {
    const time = clockTime(word, meridiem, false);
    if (time) return { len: lead + 2, time, exact: true };
  }
  const time = clockTime(word, undefined, lead === 1);
  return time ? { len: lead + 1, time, exact: /[ap]m$/.test(word) } : null;
}

function readDaypart(words: Words, at: number): (TimeRead & { readonly name: string }) | null {
  const the = wordAt(words, at) === 'in' && wordAt(words, at + 1) === 'the' ? 2 : 0;
  const word = wordAt(words, at + the);
  const time = daypartOf(word);
  return word !== undefined && time ? { len: the + 1, time, name: word } : null;
}

interface WhenRead {
  readonly len: number;
  readonly date: PlainDate;
  readonly time: PlainTime | null;
  /** Only a time was given (its day is today or tomorrow, or a repeat's first day). */
  readonly timeOnly?: boolean;
}

interface TimeAfter {
  readonly len: number;
  readonly time: PlainTime | null;
}

/** A time after a day ("fri 5pm", "fri in the morning", "fri evening at 7"), unless the day came with one other than a part of the day ("tonight 8pm"). */
function timeAfter(words: Words, at: number, day: DateRead): TimeAfter {
  if (day.time) return day.daypart === undefined ? { len: day.len, time: day.time } : closer(words, at + day.len, day.len, day.time, day.daypart);
  const clock = readTime(words, at + day.len);
  if (clock) return { len: day.len + clock.len, time: clock.time };
  const part = readDaypart(words, at + day.len);
  return part ? closer(words, at + day.len + part.len, day.len + part.len, part.time, part.name) : { len: day.len, time: null };
}

/** A clock time after a part of the day says it closer; in the evening a bare hour is after noon ("tonight at 8" is 20:00). */
function closer(words: Words, at: number, len: number, time: PlainTime, daypart: string): TimeAfter {
  const clock = readTime(words, at);
  if (!clock) return { len, time };
  const late = LATE_PARTS.has(daypart) && !clock.exact && clock.time.hour < 12;
  return { len: len + clock.len, time: late ? { hour: clock.time.hour + 12, minute: clock.time.minute } : clock.time };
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
  // "5pm tomorrow", "8pm tonight".
  if (after && (!after.time || after.daypart !== undefined)) return { len: time.len + after.len, date: notPassed(after.date, after.today, time.time, ctx), time: time.time };
  // A time alone: today, or tomorrow once it has passed.
  return { len: time.len, date: minutesOf(time.time) > ctx.minutes ? ctx.today : addDays(ctx.today, 1), time: time.time, timeOnly: true };
}

// ------------------------------------------------------------------- repeats

interface RepeatRead {
  readonly len: number;
  readonly rule: Rule;
  /** The day its words name ("every 14 feb"): its first day is looked for from there. */
  readonly from?: PlainDate;
}

const ONE: Rule = { freq: 'DAILY', interval: 1, days: [], nth: null, monthDay: null };
const rule = (freq: Freq, extra: Partial<Rule> = {}): Rule => ({ ...ONE, freq, ...extra });
const WEEKDAY_RULE = rule('WEEKLY', { days: WEEKDAYS });

const SIMPLE_REPEATS: Readonly<Record<string, Rule>> = {
  daily: rule('DAILY'),
  weekly: rule('WEEKLY'),
  monthly: rule('MONTHLY'),
  quarterly: rule('MONTHLY', { interval: 3 }),
  yearly: rule('YEARLY'),
  annually: rule('YEARLY'),
  biweekly: rule('WEEKLY', { interval: 2 }),
  fortnightly: rule('WEEKLY', { interval: 2 }),
  weekdays: WEEKDAY_RULE,
};

const UNIT_FREQ: Readonly<Record<string, Freq>> = { day: 'DAILY', days: 'DAILY', week: 'WEEKLY', weeks: 'WEEKLY', month: 'MONTHLY', months: 'MONTHLY', year: 'YEARLY', years: 'YEARLY' };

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
  if (WORKDAYS.has(word)) return { len: 1, rule: WEEKDAY_RULE };
  if (word === 'weekend') return { len: 1, rule: rule('WEEKLY', { days: ['SA', 'SU'] }) };
  if (unit === undefined || !Object.hasOwn(UNIT_FREQ, unit)) return null;
  let interval = 0;
  if (word === 'other') interval = 2;
  else if (/^\d{1,2}$/.test(word)) interval = Number(word);
  return interval >= 1 ? { len: 2, rule: rule(UNIT_FREQ[unit] ?? 'DAILY', { interval }) } : null;
}

/** "every 14 feb", "every feb 14", "every 14th of february": once a year, from the coming one. */
function everyDate(words: Words, at: number, ctx: Ctx): RepeatRead | null {
  const date = dayAndMonth(words, at, ctx);
  return date ? { len: date.len, rule: rule('YEARLY'), from: date.date } : null;
}

/** "of the month", "of every month", "of each month", "of month" after a day of the month: how many words. */
function monthTail(words: Words, at: number): number {
  if (wordAt(words, at) !== 'of') return 0;
  const which = wordAt(words, at + 1);
  if (which === 'month') return 2;
  return wordAt(words, at + 2) === 'month' && (which === 'the' || which === 'every' || which === 'each') ? 3 : 0;
}

/** "every 2nd tue (of the month)", "every last day (of the month)", "every 15th". */
function everyInMonth(words: Words, at: number, word: string, unit: string | undefined): RepeatRead | null {
  const nth = Object.hasOwn(ORDINALS, word) ? ORDINALS[word] : undefined;
  const nthDay = weekdayOf(unit);
  if (nth !== undefined && nthDay !== null) return { len: 2 + monthTail(words, at + 2), rule: rule('MONTHLY', { days: [code(nthDay)], nth }) };
  if (word === 'last' && unit === 'day') return { len: 2 + monthTail(words, at + 2), rule: rule('MONTHLY', { monthDay: -1 }) };
  const number = ordinalNumber(word);
  return number === null ? null : { len: 1 + monthTail(words, at + 1), rule: rule('MONTHLY', { monthDay: number }) };
}

/** The words after "every". */
function everyWhat(words: Words, at: number, ctx: Ctx): RepeatRead | null {
  const word = wordAt(words, at);
  if (word === undefined) return null;
  const unit = wordAt(words, at + 1);
  const found = everyUnit(word, unit) ?? everyDate(words, at, ctx) ?? everyInMonth(words, at, word, unit);
  if (found) return found;
  const list = dayList(words, at);
  return list ? { len: list.len, rule: rule('WEEKLY', { days: list.days }) } : null;
}

function repeatWords(words: Words, at: number, ctx: Ctx): RepeatRead | null {
  const word = wordAt(words, at);
  if (word === undefined) return null;
  const simple = Object.hasOwn(SIMPLE_REPEATS, word) ? SIMPLE_REPEATS[word] : undefined;
  if (simple) return { len: 1, rule: simple };
  if (word === 'every') {
    const what = everyWhat(words, at + 1, ctx);
    return what ? { ...what, len: what.len + 1 } : null;
  }
  if (word === 'on') {
    const next = wordAt(words, at + 1);
    if (next === 'weekdays') return { len: 2, rule: WEEKDAY_RULE };
    const day = pluralWeekday(next);
    if (day !== null) {
      const list = dayList(words, at + 1);
      return { len: 1 + (list?.len ?? 1), rule: rule('WEEKLY', { days: list?.days ?? [code(day)] }) };
    }
  }
  return null;
}

/** "weekly on tuesdays", "every 2 weeks on friday": the days of a weekly repeat that has none. */
function withDays(words: Words, at: number, found: RepeatRead): RepeatRead {
  const after = at + found.len;
  if (found.rule.freq !== 'WEEKLY' || found.rule.days.length || wordAt(words, after) !== 'on') return found;
  if (wordAt(words, after + 1) === 'weekdays') return { ...found, len: found.len + 2, rule: { ...found.rule, days: WEEKDAYS } };
  const list = dayList(words, after + 1);
  return list ? { ...found, len: found.len + 1 + list.len, rule: { ...found.rule, days: list.days } } : found;
}

function readRepeat(words: Words, at: number, ctx: Ctx): RepeatRead | null {
  const found = repeatWords(words, at, ctx);
  return found ? withDays(words, at, found) : null;
}

type SpanUnit = 'd' | 'w' | 'm' | 'y';
/** How long a repeat goes on ("for 2 weeks"), counted from its first day. */
interface Lasting {
  readonly amount: number;
  readonly unit: SpanUnit;
}
type Ending = { readonly len: number } & ({ readonly day: PlainDate } | { readonly lasting: Lasting });

/** A repeat's end: "until jan 31", "till end of month", "through fri", "ending jan 5", "for 2 weeks", "for 10 days". */
function readEnd(words: Words, at: number, ctx: Ctx): Ending | null {
  const word = wordAt(words, at);
  if (word === 'for') {
    const amount = amountOf(wordAt(words, at + 1) ?? '');
    const unit = unitOf(wordAt(words, at + 2) ?? '');
    return amount && (unit === 'd' || unit === 'w' || unit === 'm' || unit === 'y') ? { len: 3, lasting: { amount, unit } } : null;
  }
  if (!END_WORDS.has(word ?? '')) return null;
  const day = readDate(words, at + 1, ctx, true);
  return day && !day.time ? { len: 1 + day.len, day: day.date } : null;
}

/** The rule with an end at the end of `day` in the zone. */
function ruleUntil(body: string, day: PlainDate, ctx: Ctx): string {
  const parsed = readRule(body);
  return parsed ? ruleText({ ...parsed, until: untilEndOf(day, ctx.zone) }) : body;
}

/** The last day of `lasting` from `first` ("for 2 weeks" from Tue 22 Dec ends Mon 4 Jan). */
function lastDay(first: PlainDate, lasting: Lasting): PlainDate {
  const { amount, unit } = lasting;
  if (unit === 'd' || unit === 'w') return addDays(first, amount * (unit === 'w' ? 7 : 1) - 1);
  return addDays(addMonths(first, amount * (unit === 'y' ? 12 : 1)), -1);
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
  // "!high", "!1"; "p1" … "p4" as a word of its own.
  const priority = /^!([a-z0-9]{1,8})$/.exec(token.word)?.[1] ?? /^p([1-4])$/.exec(token.word)?.[1];
  const level = priority !== undefined && Object.hasOwn(PRIORITIES, priority) ? PRIORITIES[priority] : undefined;
  if (level) return { len: 1, parts: [{ kind: 'priority', value: level, label: t(`planner.priority.${level}`) }] };
  return null;
}

// ------------------------------------------------------------------- reminders

type RemindUnit = 'min' | 'h' | 'd' | 'w';
/** How a reminder's time is found, once the due is known. */
type RemindHow =
  /** At the due ("remind me to …"). */
  | { readonly type: 'due' }
  /** Before the due ("remind me 30m before"). */
  | { readonly type: 'before'; readonly amount: number; readonly unit: RemindUnit }
  /** At a time of its own ("remind me tomorrow at 9"): with no other due, that is the due. `lead`: the words before the time. */
  | { readonly type: 'at'; readonly when: WhenRead; readonly lead: number };

/** Remind parts read, and how their time is found. */
const reminds = new WeakMap<object, RemindHow>();

const REMIND_UNITS: Readonly<Record<string, RemindUnit>> = {
  m: 'min', min: 'min', mins: 'min', minute: 'min', minutes: 'min',
  h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h',
  d: 'd', day: 'd', days: 'd',
  w: 'w', wk: 'w', wks: 'w', week: 'w', weeks: 'w',
};

function remindUnit(word: string | undefined): RemindUnit | null {
  return word !== undefined && Object.hasOwn(REMIND_UNITS, word) ? (REMIND_UNITS[word] ?? null) : null;
}

/** "30m before", "1 day before", "an hour before". */
function readBefore(words: Words, at: number): { readonly len: number; readonly amount: number; readonly unit: RemindUnit } | null {
  const word = wordAt(words, at);
  if (word === undefined) return null;
  const compact = /^(\d{1,3})([a-z]+)$/.exec(word);
  const short = compact ? remindUnit(compact[2]) : null;
  if (compact && short && wordAt(words, at + 1) === 'before') return { len: 2, amount: Number(compact[1]), unit: short };
  const amount = amountOf(word);
  const unit = remindUnit(wordAt(words, at + 1));
  return amount !== null && unit && wordAt(words, at + 2) === 'before' ? { len: 3, amount, unit } : null;
}

function remindFound(len: number, how: RemindHow): Found {
  const made: Made = { kind: 'remind', value: { date: '', time: null, at: '' }, label: '' };
  reminds.set(made, how);
  return { len, parts: [made] };
}

/** "remind me 30m before", "remind 2 hours before", "remind me at 4pm", "remind me tomorrow at 9", and "remind me to" in front. */
function readRemind(words: Words, at: number, ctx: Ctx): Found | null {
  if (wordAt(words, at) !== 'remind') return null;
  const lead = wordAt(words, at + 1) === 'me' ? 2 : 1;
  if (at === 0 && lead === 2 && wordAt(words, at + 2) === 'to') return remindFound(3, { type: 'due' });
  const before = readBefore(words, at + lead);
  if (before) return remindFound(lead + before.len, { type: 'before', amount: before.amount, unit: before.unit });
  const when = readWhen(words, at + lead, ctx, true);
  return when ? remindFound(lead + when.len, { type: 'at', when, lead }) : null;
}

const UNIT_MINUTES: Readonly<Record<RemindUnit, number>> = { min: 1, h: 60, d: 1440, w: 10_080 };

/** The reminder's instant: from the due, or its own (a time alone is on the due day, or the day before when that is after the due). */
function remindInstant(how: RemindHow, due: WhenPart | undefined, ctx: Ctx): number | null {
  if (how.type === 'at') {
    const { when } = how;
    const own = toInstant(when.date, when.time ?? { hour: 9, minute: 0 }, ctx.zone);
    if (!when.timeOnly || !due || !when.time) return own;
    const day = fromISODate(due.value.date) ?? when.date;
    const that = toInstant(day, when.time, ctx.zone);
    return that > Date.parse(due.value.at) ? toInstant(addDays(day, -1), when.time, ctx.zone) : that;
  }
  if (!due) return null;
  const at = Date.parse(due.value.at);
  if (how.type === 'due') return at;
  if (how.unit === 'min' || how.unit === 'h') return at - how.amount * UNIT_MINUTES[how.unit] * 60_000;
  // Days and weeks keep the clock time across a change of clocks.
  const { date, time } = zonedParts(at, ctx.zone);
  return toInstant(addDays(date, -how.amount * (how.unit === 'w' ? 7 : 1)), time, ctx.zone);
}

function remindLabel(how: RemindHow, value: When, ctx: Ctx): string {
  if (how.type === 'before') return t('planner.capture.remindBefore', { amount: t(`planner.capture.unit.${how.unit}`, { count: how.amount }) });
  const date = fromISODate(value.date);
  const [hour = 9, minute = 0] = (value.time ?? '09:00').split(':').map(Number);
  return t('planner.capture.remindAt', { when: date ? whenLabel(date, { hour, minute }, ctx) : value.at });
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

/** An instant as a reminder's value: its day and time in the zone. */
function instantValue(at: number, ctx: Ctx): When {
  const { date, time } = zonedParts(at, ctx.zone);
  return { date: toISODate(date), time: toISOTime(time), at: new Date(at).toISOString() };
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

const SINGLE: ReadonlySet<CaptureKind> = new Set(['due', 'start', 'repeat', 'remind', 'priority']);

type RepeatPart = Extract<CapturePart, { kind: 'repeat' }>;
type WhenPart = Extract<CapturePart, { kind: 'due' | 'start' | 'remind' }>;
const isRepeat = (part: CapturePart): part is RepeatPart => part.kind === 'repeat';
const isWhen =
  (kind: 'due' | 'start') =>
  (part: CapturePart): part is WhenPart =>
    part.kind === kind;

/** Whether a part may join the ones found so far: one due, start, repeat, reminder and priority; each person and label once. */
function fits(parts: readonly CapturePart[], next: Made): boolean {
  if (SINGLE.has(next.kind)) return !parts.some((part) => part.kind === next.kind);
  return !parts.some((part) => part.kind === next.kind && part.value === next.value);
}

function readRepeatPart(words: Words, at: number, ctx: Ctx): Found | null {
  const found = readRepeat(words, at, ctx);
  if (!found) return null;
  const body = ruleText(found.rule);
  // `first` holds the day the words name until settleRepeat finds the first day.
  return { len: found.len, parts: [{ kind: 'repeat', value: { rule: body, first: found.from ? toISODate(found.from) : '' }, label: describeRule(body, ctx.locale, ctx.zone) }] };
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

/** What the reading found out about the parts placed. */
interface Marks {
  /** Due parts read from a time alone, which a repeat moves to its first day. */
  readonly moved: WeakSet<object>;
  /** Remind parts, and how their time is found. */
  readonly remind: WeakMap<object, RemindHow>;
  /** A reminder with a time of its own, as the parts it becomes when the line has no other due: at the due, and the due. */
  readonly split: WeakMap<object, readonly [CapturePart, CapturePart]>;
  /** Repeats that go on for a while ("for 2 weeks"): their end is found with their first day. */
  readonly lasting: WeakMap<object, Lasting>;
}

/** Kinds that may sit between a repeat and its end ("every day at 9am until jan 31"). */
const BETWEEN: ReadonlySet<CaptureKind> = new Set(['due', 'start', 'remind']);

/**
 * A repeat's end, read after it: the repeat's words now reach to the end's
 * (over the time between, which keeps its own chip). With that chip closed,
 * the repeat and its end stay words.
 */
function endRepeat(reading: Reading, ending: Ending, last: Token): void {
  const { parts, open, text, keep, ctx, marks } = reading;
  const repeat = parts[open];
  if (repeat?.kind !== 'repeat') return;
  const reach = { ...repeat, end: last.end };
  if (keep.has(partKey(text, reach))) {
    parts.splice(open, 1);
    return;
  }
  if ('lasting' in ending) {
    marks.lasting.set(reach, ending.lasting);
    parts[open] = reach;
    return;
  }
  const rule = ruleUntil(reach.value.rule, ending.day, ctx);
  parts[open] = { ...reach, value: { ...reach.value, rule }, label: describeRule(rule, ctx.locale, ctx.zone) };
}

/** A line being read: what it is, and the parts so far. */
interface Reading {
  readonly text: string;
  readonly words: Words;
  readonly keep: ReadonlySet<string>;
  readonly ctx: Ctx;
  readonly marks: Marks;
  readonly parts: CapturePart[];
  /** Where in `parts` a repeat is that the next words may still end (-1: none). */
  open: number;
}

/** A repeat's end at `at`, joined to it: how many words it took (0: none there). */
function endAt(reading: Reading, at: number): number {
  if (reading.open < 0) return 0;
  const ending = readEnd(reading.words, at, reading.ctx);
  const last = ending ? reading.words[at + ending.len - 1] : undefined;
  if (!ending || !last) return 0;
  endRepeat(reading, ending, last);
  reading.open = -1;
  return ending.len;
}

/** Place what was read at `at`. Kept words stay words, all of them (a part of them isn't read again). */
function place(reading: Reading, found: Found, at: number): void {
  const { text, words, keep, ctx, marks, parts } = reading;
  let repeat = false;
  let between = true;
  for (const [index, part] of placed(found, words, at).entries()) {
    const made = found.parts[index];
    if (keep.has(partKey(text, part)) || !fits(parts, part)) {
      between = false;
      continue;
    }
    if (made) mark(made, part, words, at, ctx, marks);
    parts.push(part);
    if (part.kind === 'repeat') {
      reading.open = parts.length - 1;
      repeat = true;
    } else if (!BETWEEN.has(part.kind)) between = false;
  }
  // Only the repeat's time or day may sit between it and its end.
  if (!repeat && !between) reading.open = -1;
}

/** Note what a placed part was read as. */
function mark(made: Made, part: CapturePart, words: Words, at: number, ctx: Ctx, marks: Marks): void {
  if (timeOnly.has(made)) marks.moved.add(part);
  const how = reminds.get(made);
  if (!how) return;
  marks.remind.set(part, how);
  if (how.type !== 'at') return;
  const lead = words[at + how.lead - 1];
  const from = words[at + how.lead];
  if (!lead || !from) return;
  const atDue = { ...part, end: lead.end } as CapturePart;
  const dueMade = whenPart('due', how.when, ctx);
  const due = { ...dueMade, start: from.start, end: part.end } as CapturePart;
  marks.remind.set(atDue, { type: 'due' });
  if (timeOnly.has(dueMade)) marks.moved.add(due);
  marks.split.set(part, [atDue, due]);
}

/** Read the parts of a line. */
export function capture(text: string, options: CaptureOptions): Capture {
  const ctx = contextOf(options);
  const keep = new Set(options.keep ?? []);
  const words = tokenize(text);
  const people = options.people ?? [];
  const parts: CapturePart[] = [];
  const marks: Marks = { moved: new WeakSet(), remind: new WeakMap(), split: new WeakMap(), lasting: new WeakMap() };
  const reading: Reading = { text, words, keep, ctx, marks, parts, open: -1 };
  let at = 0;
  while (at < words.length) {
    const token = words[at];
    if (!token) break;
    const ended = endAt(reading, at);
    if (ended) {
      at += ended;
      continue;
    }
    const found = longest(readSign(token, people), readRemind(words, at, ctx), readRepeatPart(words, at, ctx), readStart(words, at, ctx), readDue(words, at, ctx));
    if (!found) {
      reading.open = -1;
      at += 1;
      continue;
    }
    place(reading, found, at);
    at += found.len;
  }
  const settled = settleRemind(settleRepeat(splitRemind(parts, marks, text, keep), marks, ctx), marks.remind, ctx);
  return { text: rest(text, settled), parts: settled };
}

/** "remind me tomorrow at 9" in a line with no other due: that is the due, and the reminder is at it ("remind me" its words). */
function splitRemind(parts: readonly CapturePart[], marks: Marks, text: string, keep: ReadonlySet<string>): CapturePart[] {
  const split = parts.some(isWhen('due')) ? undefined : parts.find((part) => marks.split.has(part));
  const pair = split ? marks.split.get(split) : undefined;
  if (!split || !pair) return [...parts];
  return parts.flatMap((part) => (part === split ? pair.filter((one) => !keep.has(partKey(text, one))) : [part]));
}

/** Each reminder's time and words, now the due is known; one that needs a due and has none stays words. */
function settleRemind(parts: readonly CapturePart[], how: WeakMap<object, RemindHow>, ctx: Ctx): CapturePart[] {
  const due = parts.find(isWhen('due'));
  return parts.flatMap((part): CapturePart[] => {
    if (part.kind !== 'remind') return [part];
    const found = how.get(part);
    const at = found ? remindInstant(found, due, ctx) : null;
    if (!found || at === null) return [];
    const value = instantValue(at, ctx);
    return [{ ...part, value, label: remindLabel(found, value, ctx) }];
  });
}

/**
 * A repeat names the task's first day. With a due day, that is it; a due that
 * was only a time ("every monday at 9") moves to the rule's first day; with no
 * due, the rule's first day from today (or from its start day, or the day its
 * words name) is the due day, which the repeat's chip says ("Every Monday,
 * starting Mon 29 Dec").
 */
function settleRepeat(parts: readonly CapturePart[], marks: Marks, ctx: Ctx): CapturePart[] {
  const { moved } = marks;
  const repeat = parts.find(isRepeat);
  if (!repeat) return [...parts];
  const body = repeat.value.rule;
  const due = parts.find(isWhen('due'));
  const start = parts.find(isWhen('start'));
  // Its first day is looked for from the day its words name ("every 14 feb"), else its start day, else today.
  const named = fromISODate(repeat.value.first) ?? (start ? fromISODate(start.value.date) : null);
  const from = named && compareDates(named, ctx.today) > 0 ? named : ctx.today;
  const firstFrom = (time: string | null) => {
    const passed = time !== null && Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) <= ctx.minutes;
    const first = firstDay(body, from);
    return passed && sameDate(first, ctx.today) ? firstDay(body, addDays(ctx.today, 1)) : first;
  };
  return parts.map((part): CapturePart => {
    if (part.kind === 'due' && moved.has(part)) {
      const day = firstFrom(part.value.time);
      const [hour = 9, minute = 0] = (part.value.time ?? '09:00').split(':').map(Number);
      const time = { hour, minute };
      return { ...part, value: whenValue('due', day, time, ctx), label: whenLabel(day, time, ctx) };
    }
    if (part.kind !== 'repeat') return part;
    const given = due && !moved.has(due) ? fromISODate(due.value.date) : null;
    const day = given ?? firstFrom(due?.value.time ?? null);
    // "for 2 weeks": it ends that long after its first day.
    const lasting = marks.lasting.get(part);
    const rule = lasting ? ruleUntil(body, lastDay(day, lasting), ctx) : body;
    const said = rule === body ? part.label : describeRule(rule, ctx.locale, ctx.zone);
    const label = due ? said : t('planner.capture.repeatFrom', { rule: said, when: dayLabel(day, ctx) });
    return { ...part, value: { rule, first: toISODate(day) }, label };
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
  /** The reminder's instant. */
  remindAt?: string;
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
    else if (part.kind === 'remind') out.remindAt = part.value.at;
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
