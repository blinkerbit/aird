// Repeating events: the occurrences of a JSCalendar event between two instants.
//
// The calendar expands every event here rather than asking Stalwart to
// (CalendarEvent/query's after/before filter saw only first occurrences when
// this was written). Rules run on the wall clock of the event's
// own zone (floating events use the display zone), with RFC 5545 semantics:
// BYxxx parts expand or limit by frequency, BYSETPOS picks from each period,
// the start is always the first occurrence, COUNT counts it, UNTIL is inclusive.
import { applyPatch } from '@engine';
import { daysInMonth, zonedParts } from '@lib/time';
import { compareLocal, DAY_MS, endInstant, formatLocal, instantOf, MINUTE_MS, parseDuration, parseLocal, validZone } from './time';
import type { LocalParts } from './time';
import type { CalendarEvent, EventPatch, Frequency, LocalDateTime, NDay, RecurrenceRule, Weekday } from './types';
import { weekdayNumber } from './types';

/** One occurrence of an event. */
export interface Instance {
  /** The occurrence's recurrence id (its original start), or null for a single event. */
  readonly recurrenceId: LocalDateTime | null;
  /** The event as this occurrence is (overrides applied). */
  readonly event: CalendarEvent;
  readonly start: number;
  readonly end: number;
}

export interface ExpandOptions {
  /** Occurrences that overlap [from, to) (instants, ms). */
  readonly from: number;
  readonly to: number;
  /** Zone for floating times. */
  readonly zone: string;
  /** Stop after this many occurrences (default 2000). */
  readonly limit?: number;
}

const MAX_PERIODS = 200_000;

/** A wall-clock time as milliseconds since 1970 on a clock that has no zone. */
// eslint-disable-next-line sonarjs/redundant-type-aliases -- wall-clock milliseconds, not instants
type Wall = number;

function wallOf(parts: LocalParts): Wall {
  return Date.UTC(parts.date.year, parts.date.month - 1, parts.date.day, parts.time.hour, parts.time.minute, parts.second);
}

function partsOf(wall: Wall): LocalParts {
  const d = new Date(wall);
  return {
    date: { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() },
    time: { hour: d.getUTCHours(), minute: d.getUTCMinutes() },
    second: d.getUTCSeconds(),
  };
}

function localOfWall(wall: Wall): LocalDateTime {
  const p = partsOf(wall);
  return formatLocal(p.date, p.time, p.second);
}

const dayWall = (year: number, month: number, day: number): Wall => Date.UTC(year, month - 1, day);
const weekdayOfWall = (wall: Wall): number => new Date(wall).getUTCDay();

function uniqueSorted(values: readonly number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

/** Days (as Walls at midnight) of a month that a rule picks, before times are added. */
function monthDays(rule: RecurrenceRule, year: number, month: number, startDay: number, scopeByDay: boolean): Wall[] {
  const dim = daysInMonth(year, month);
  let days: number[] = [];
  if (rule.byMonthDay?.length) {
    days = rule.byMonthDay.map((d) => (d > 0 ? d : dim + d + 1)).filter((d) => d >= 1 && d <= dim);
    if (rule.byDay?.length) {
      const allowed = new Set(rule.byDay.map((nd) => weekdayNumber(nd.day)));
      days = days.filter((d) => allowed.has(weekdayOfWall(dayWall(year, month, d))));
    }
  } else if (rule.byDay?.length && scopeByDay) {
    for (const nd of rule.byDay) days.push(...nthDays(nd, dayWall(year, month, 1), dim));
    return uniqueSorted(days.map((d) => dayWall(year, month, 1) + (d - 1) * DAY_MS));
  } else if (startDay <= dim) {
    days = [startDay];
  } else if (rule.skip === 'backward') {
    days = [dim];
  } else if (rule.skip === 'forward') {
    return [dayWall(year, month, dim) + DAY_MS];
  }
  return uniqueSorted(days).map((d) => dayWall(year, month, d));
}

/** Day numbers (1-based within a span starting at `first` of `length` days) matching an NDay. */
function nthDays(nd: NDay, first: Wall, length: number): number[] {
  const target = weekdayNumber(nd.day);
  const offset = (target - weekdayOfWall(first) + 7) % 7;
  const all: number[] = [];
  for (let d = offset + 1; d <= length; d += 7) all.push(d);
  if (!nd.nthOfPeriod) return all;
  const pick = nd.nthOfPeriod > 0 ? all[nd.nthOfPeriod - 1] : all[all.length + nd.nthOfPeriod];
  return pick === undefined ? [] : [pick];
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** The first day of week 1 of a year: the week (starting on `wkst`) that holds 4 January. */
function weekOneStart(year: number, wkst: number): Wall {
  const jan4 = dayWall(year, 1, 4);
  return jan4 - ((weekdayOfWall(jan4) - wkst + 7) % 7) * DAY_MS;
}

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

/** The weekdays a rule picks (the start's own weekday when it names none). */
function ruleWeekdays(rule: RecurrenceRule, startDay: Wall): number[] {
  return rule.byDay?.length ? rule.byDay.map((nd) => weekdayNumber(nd.day)) : [weekdayOfWall(startDay)];
}

/** Whether a month (1–12) passes the rule's BYMONTH. */
function inMonths(rule: RecurrenceRule, month: number): boolean {
  return !rule.byMonth?.length || rule.byMonth.some((m) => Number.parseInt(m, 10) === month);
}

function byYearDayDays(rule: RecurrenceRule, year: number): Wall[] {
  const jan1 = dayWall(year, 1, 1);
  const length = isLeap(year) ? 366 : 365;
  return (rule.byYearDay ?? [])
    .map((n) => (n > 0 ? n : length + n + 1))
    .filter((n) => n >= 1 && n <= length)
    .map((n) => jan1 + (n - 1) * DAY_MS);
}

function byWeekNoDays(rule: RecurrenceRule, year: number, start: LocalParts, wkst: number): Wall[] {
  const first = weekOneStart(year, wkst);
  const weeks = Math.round((weekOneStart(year + 1, wkst) - first) / (7 * DAY_MS));
  const weekdays = ruleWeekdays(rule, dayWall(start.date.year, start.date.month, start.date.day));
  const days: Wall[] = [];
  for (const raw of rule.byWeekNo ?? []) {
    const week = raw > 0 ? raw : weeks + raw + 1;
    if (week < 1 || week > weeks) continue;
    const weekStart = first + (week - 1) * 7 * DAY_MS;
    for (const wd of weekdays) days.push(weekStart + ((wd - wkst + 7) % 7) * DAY_MS);
  }
  return days;
}

/** Days of a year a rule picks, from whichever BYxxx part leads. */
function yearCandidates(rule: RecurrenceRule, year: number, start: LocalParts, wkst: number, months: readonly number[] | null): Wall[] {
  if (rule.byYearDay?.length) return byYearDayDays(rule, year);
  if (rule.byWeekNo?.length) return byWeekNoDays(rule, year, start, wkst);
  if (months) return months.flatMap((month) => monthDays(rule, year, month, start.date.day, true));
  if (rule.byMonthDay?.length) return MONTHS.flatMap((month) => monthDays(rule, year, month, start.date.day, false));
  if (rule.byDay?.length) {
    const jan1 = dayWall(year, 1, 1);
    const length = isLeap(year) ? 366 : 365;
    return rule.byDay.flatMap((nd) => nthDays(nd, jan1, length).map((d) => jan1 + (d - 1) * DAY_MS));
  }
  return monthDays(rule, year, start.date.month, start.date.day, false);
}

function yearDays(rule: RecurrenceRule, year: number, start: LocalParts, wkst: number): Wall[] {
  const months = rule.byMonth?.length ? uniqueSorted(rule.byMonth.map((m) => Number.parseInt(m, 10)).filter((m) => m >= 1 && m <= 12)) : null;
  let days = yearCandidates(rule, year, start, wkst, months);
  if (months && (rule.byYearDay?.length || rule.byWeekNo?.length)) {
    days = days.filter((wall) => months.includes(new Date(wall).getUTCMonth() + 1));
  }
  return uniqueSorted(days);
}

function limitDay(rule: RecurrenceRule, wall: Wall): boolean {
  const d = new Date(wall);
  if (rule.byMonth?.length && !rule.byMonth.some((m) => Number.parseInt(m, 10) === d.getUTCMonth() + 1)) return false;
  if (rule.byMonthDay?.length) {
    const dim = daysInMonth(d.getUTCFullYear(), d.getUTCMonth() + 1);
    if (!rule.byMonthDay.some((n) => (n > 0 ? n : dim + n + 1) === d.getUTCDate())) return false;
  }
  if (rule.byDay?.length && !rule.byDay.some((nd) => weekdayNumber(nd.day) === d.getUTCDay())) return false;
  return true;
}

function times(rule: RecurrenceRule, start: LocalParts): number[] {
  const hours = rule.byHour?.length ? rule.byHour : [start.time.hour];
  const minutes = rule.byMinute?.length ? rule.byMinute : [start.time.minute];
  const seconds = rule.bySecond?.length ? rule.bySecond : [start.second];
  const out: number[] = [];
  for (const h of hours) for (const m of minutes) for (const s of seconds) out.push(((h * 60 + m) * 60 + s) * 1000);
  return uniqueSorted(out);
}

function setPositions(rule: RecurrenceRule, list: Wall[]): Wall[] {
  if (!rule.bySetPosition?.length) return list;
  const picked = rule.bySetPosition.map((n) => (n > 0 ? list[n - 1] : list[list.length + n])).filter((w): w is Wall => w !== undefined);
  return uniqueSorted(picked);
}

function monthIndex(wall: Wall): number {
  const d = new Date(wall);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

interface Period {
  /** Candidates of the period, sorted. */
  readonly candidates: Wall[];
  /** The earliest wall time the period can hold. */
  readonly begins: Wall;
}

interface PeriodContext {
  readonly rule: RecurrenceRule;
  readonly start: LocalParts;
  readonly startWall: Wall;
  readonly startDay: Wall;
  readonly wkst: number;
  /** The day's times added to each day, then BYSETPOS applied. */
  readonly withTimes: (days: Wall[]) => Wall[];
}

function yearlyPeriod(c: PeriodContext, n: number): Period {
  const year = c.start.date.year + n;
  return { begins: dayWall(year, 1, 1), candidates: c.withTimes(yearDays(c.rule, year, c.start, c.wkst)) };
}

function monthlyPeriod(c: PeriodContext, n: number): Period {
  const index = c.start.date.year * 12 + (c.start.date.month - 1) + n;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const candidates = inMonths(c.rule, month) ? c.withTimes(monthDays(c.rule, year, month, c.start.date.day, true)) : [];
  return { begins: dayWall(year, month, 1), candidates };
}

function weeklyPeriod(c: PeriodContext, n: number): Period {
  const weekStart = c.startDay - ((weekdayOfWall(c.startDay) - c.wkst + 7) % 7) * DAY_MS + n * 7 * DAY_MS;
  const days = uniqueSorted(ruleWeekdays(c.rule, c.startDay).map((wd) => weekStart + ((wd - c.wkst + 7) % 7) * DAY_MS));
  return { begins: weekStart, candidates: c.withTimes(days.filter((day) => inMonths(c.rule, new Date(day).getUTCMonth() + 1))) };
}

function dailyPeriod(c: PeriodContext, n: number): Period {
  const day = c.startDay + n * DAY_MS;
  return { begins: day, candidates: limitDay(c.rule, day) ? c.withTimes([day]) : [] };
}

const SUB_DAY_STEP: Partial<Record<Frequency, number>> = { hourly: 3_600_000, minutely: MINUTE_MS, secondly: 1000 };

function subDayPeriod(c: PeriodContext, n: number): Period {
  const at = c.startWall + n * (SUB_DAY_STEP[c.rule.frequency] ?? 1000);
  const d = new Date(at);
  const { rule } = c;
  const hourOk = !rule.byHour?.length || rule.byHour.includes(d.getUTCHours());
  const minuteOk = rule.frequency === 'hourly' || !rule.byMinute?.length || rule.byMinute.includes(d.getUTCMinutes());
  const ok = hourOk && minuteOk && limitDay(rule, Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  return { begins: at, candidates: ok ? [at] : [] };
}

const PERIOD_OF: Readonly<Record<Frequency, (c: PeriodContext, n: number) => Period>> = {
  yearly: yearlyPeriod,
  monthly: monthlyPeriod,
  weekly: weeklyPeriod,
  daily: dailyPeriod,
  hourly: subDayPeriod,
  minutely: subDayPeriod,
  secondly: subDayPeriod,
};

/** Periods of a rule, from period number `first` on. */
function* periods(rule: RecurrenceRule, start: LocalParts, first: number): Generator<Period> {
  const interval = Math.max(1, rule.interval ?? 1);
  const dayTimes = times(rule, start);
  const context: PeriodContext = {
    rule,
    start,
    startWall: wallOf(start),
    startDay: dayWall(start.date.year, start.date.month, start.date.day),
    wkst: weekdayNumber(rule.firstDayOfWeek ?? 'mo'),
    withTimes: (days) => setPositions(rule, days.flatMap((day) => dayTimes.map((ms) => day + ms))),
  };
  // A frequency the server shouldn't send walks by the second, like the old default.
  const periodOf = (PERIOD_OF as Partial<Record<string, (c: PeriodContext, n: number) => Period>>)[rule.frequency] ?? subDayPeriod;
  for (let k = first; k < first + MAX_PERIODS; k++) yield periodOf(context, k * interval);
}

/** Period number to start from so the walk doesn't crawl from a start years ago (only without COUNT). */
function firstPeriod(rule: RecurrenceRule, start: LocalParts, lower: Wall): number {
  if (rule.count !== undefined) return 0;
  const interval = Math.max(1, rule.interval ?? 1);
  const startWall = wallOf(start);
  if (lower <= startWall) return 0;
  let periodsAway: number;
  switch (rule.frequency) {
    case 'yearly':
      periodsAway = new Date(lower).getUTCFullYear() - start.date.year;
      break;
    case 'monthly':
      periodsAway = monthIndex(lower) - monthIndex(startWall);
      break;
    case 'weekly':
      periodsAway = Math.floor((lower - startWall) / (7 * DAY_MS));
      break;
    case 'daily':
      periodsAway = Math.floor((lower - startWall) / DAY_MS);
      break;
    case 'hourly':
      periodsAway = Math.floor((lower - startWall) / 3_600_000);
      break;
    case 'minutely':
      periodsAway = Math.floor((lower - startWall) / MINUTE_MS);
      break;
    default:
      periodsAway = Math.floor((lower - startWall) / 1000);
  }
  return Math.max(0, Math.floor(periodsAway / interval) - 1);
}

/** The state of a walk through a rule's periods. */
interface Walk {
  readonly startWall: Wall;
  readonly lower: Wall;
  readonly upper: Wall;
  readonly untilWall: Wall;
  readonly count: number;
  readonly sawStart: boolean;
  counted: number;
  readonly out: Wall[];
}

/** Takes a period's candidates in order; whether any counted. */
function takePeriod(walk: Walk, candidates: readonly Wall[]): boolean {
  let any = false;
  for (const wall of candidates) {
    if (wall < walk.startWall || (walk.sawStart && wall === walk.startWall)) continue;
    if (wall > walk.untilWall || walk.counted >= walk.count) break;
    any = true;
    walk.counted += 1;
    if (wall > walk.upper) break;
    if (wall >= walk.lower) walk.out.push(wall);
  }
  return any;
}

/**
 * The last wall-clock time a rule may give. UNTIL is inclusive and in the
 * event's zone, but one ending in Z is a UTC instant, and a bare date covers
 * that whole day.
 */
function untilWallOf(rule: RecurrenceRule, zone: string): Wall {
  const text = rule.until?.trim() ?? '';
  if (/z$/i.test(text) && Number.isFinite(Date.parse(text))) return wallIn(Date.parse(text), zone);
  const until = parseLocal(text);
  if (!until) return Number.POSITIVE_INFINITY;
  return text.includes('T') ? wallOf(until) : wallOf(until) + DAY_MS - 1;
}

export interface RuleWalk {
  /** Stop after this many (default 5000). */
  readonly limit?: number;
  /** The event's zone, for an UNTIL given in UTC (default UTC). */
  readonly zone?: string;
  /** A rule that takes occurrences away: the start isn't one unless the rule picks it. */
  readonly excluding?: boolean;
}

/**
 * Start times (wall clock) a rule gives from `start` on, up to `upper`,
 * skipping those before `lower` when it can tell COUNT doesn't need them.
 */
export function ruleStarts(rule: RecurrenceRule, start: LocalParts, lower: Wall, upper: Wall, options: RuleWalk = {}): Wall[] {
  const limit = options.limit ?? 5000;
  const startWall = wallOf(start);
  const first = firstPeriod(rule, start, lower);
  // The start is always the first occurrence, whether or not the rule picks it
  // (but a rule taking occurrences away takes the start only if it picks it).
  const fromStart = first === 0 && !options.excluding;
  const walk: Walk = {
    startWall,
    lower,
    upper,
    untilWall: untilWallOf(rule, options.zone ?? 'UTC'),
    count: rule.count ?? Number.POSITIVE_INFINITY,
    sawStart: fromStart,
    counted: fromStart ? 1 : 0,
    out: fromStart && startWall >= lower && startWall <= upper ? [startWall] : [],
  };
  let idle = 0;
  for (const period of periods(rule, start, first)) {
    if (period.begins > upper || period.begins > walk.untilWall || walk.counted >= walk.count || walk.out.length >= limit) break;
    idle = takePeriod(walk, period.candidates) ? 0 : idle + 1;
    // A rule that never matches (31 February) must not walk for ever.
    if (idle > 5000) break;
  }
  return walk.out;
}

/** The zone an event's wall-clock times are in (floating events use `fallback`). */
export function eventZone(event: CalendarEvent, fallback: string): string {
  return validZone(event.timeZone) ?? fallback;
}

/** How an event repeats: Stalwart's single recurrenceRule, or RFC 8984's recurrenceRules list. */
export function rulesOf(event: Pick<CalendarEvent, 'recurrenceRule' | 'recurrenceRules'>): readonly RecurrenceRule[] {
  if (event.recurrenceRule) return [event.recurrenceRule];
  return event.recurrenceRules ?? [];
}

/** The occurrences a rule takes away, in either form. */
export function excludedRulesOf(event: Pick<CalendarEvent, 'excludedRecurrenceRule' | 'excludedRecurrenceRules'>): readonly RecurrenceRule[] {
  if (event.excludedRecurrenceRule) return [event.excludedRecurrenceRule];
  return event.excludedRecurrenceRules ?? [];
}

/**
 * The properties to write for these rules. Stalwart 1.2.2 repeats an event only
 * by JSCalendar 2.0's single recurrenceRule. It stores RFC 8984's recurrenceRules
 * list, but treats such an event as a single one in invitations, phone sync and
 * free/busy. So the rule goes in recurrenceRule, and a list the event had is
 * cleared. JMAP can hold one rule; a second can't be kept.
 */
export function rulesProps(rules: readonly RecurrenceRule[], before?: Pick<CalendarEvent, 'recurrenceRules'> | null): Record<string, unknown> {
  const out: Record<string, unknown> = { recurrenceRule: rules[0] ?? null };
  if (before?.recurrenceRules) out.recurrenceRules = null;
  return out;
}

export function isRecurring(event: CalendarEvent): boolean {
  return Boolean(rulesOf(event).length || (event.recurrenceOverrides && Object.keys(event.recurrenceOverrides).length));
}

/** The start and end instants of an event as it is (not expanded). */
export function eventSpan(event: CalendarEvent, fallbackZone: string): { start: number; end: number } {
  const zone = eventZone(event, fallbackZone);
  const parts = parseLocal(event.start);
  if (!parts) return { start: Number.NaN, end: Number.NaN };
  const duration = parseDuration(event.duration);
  if (event.showWithoutTime) {
    // All-day: dates, not instants. Shown from midnight to midnight in the display zone.
    const start = instantOf(parts, null, fallbackZone);
    const end = endInstant(parts, { days: Math.max(1, duration.days + (duration.ms > 0 ? 1 : 0)), ms: 0, negative: false }, fallbackZone);
    return { start, end };
  }
  return { start: instantOf(parts, zone, fallbackZone), end: endInstant(parts, duration, zone) };
}

/** Whether a span overlaps [from, to); a zero-length one when it starts inside. */
function overlapsRange(span: { readonly start: number; readonly end: number }, from: number, to: number): boolean {
  if (!Number.isFinite(span.start)) return false;
  if (span.end <= span.start) return span.start >= from && span.start < to;
  return span.start < to && span.end > from;
}

/** The longest span of the event or any changed occurrence, plus a day. */
function longestSpan(event: CalendarEvent): number {
  const durations = [parseDuration(event.duration)];
  for (const patch of Object.values(event.recurrenceOverrides ?? {})) {
    if (typeof patch.duration === 'string') durations.push(parseDuration(patch.duration));
  }
  return Math.max(...durations.map((d) => d.days * DAY_MS + d.ms)) + DAY_MS;
}

function wallIn(ms: number, zone: string): Wall {
  const parts = zonedParts(ms, zone);
  return Date.UTC(parts.date.year, parts.date.month - 1, parts.date.day, parts.time.hour, parts.time.minute, parts.second);
}

/** Whether a rule is in a calendar we can repeat by: Gregorian (another rscale leaves only the start, as on the server). */
function gregorian(rule: RecurrenceRule): boolean {
  return !rule.rscale || rule.rscale.toLowerCase() === 'gregorian';
}

/** Whether a LocalDateTime falls between two wall times. */
function within(text: unknown, lower: Wall, upper: Wall): boolean {
  const parts = typeof text === 'string' ? parseLocal(text) : null;
  return parts !== null && wallOf(parts) >= lower && wallOf(parts) <= upper;
}

/** Recurrence ids of a series between two wall times: the rules' starts, less excluded rules, plus overrides. */
function seriesIds(event: CalendarEvent, start: LocalParts, lower: Wall, upper: Wall, walk: RuleWalk): LocalDateTime[] {
  const ids = new Set<LocalDateTime>();
  const rules = rulesOf(event).filter(gregorian);
  for (const rule of rules) {
    for (const wall of ruleStarts(rule, start, lower, upper, walk)) ids.add(localOfWall(wall));
  }
  if (!rules.length) ids.add(localOfWall(wallOf(start)));
  for (const rule of excludedRulesOf(event).filter(gregorian)) {
    for (const wall of ruleStarts(rule, start, lower, upper, { ...walk, excluding: true })) ids.delete(localOfWall(wall));
  }
  // Every override is an occurrence (an added date, or a changed one); one moved
  // here from far away counts too.
  for (const [id, patch] of Object.entries(event.recurrenceOverrides ?? {})) {
    if (within(id, lower, upper) || within(patch.start, lower, upper)) ids.add(id.slice(0, 19));
  }
  return [...ids].sort(compareLocal);
}

/** Occurrences of an event that overlap [from, to). */
export function expand(event: CalendarEvent, options: ExpandOptions): Instance[] {
  const limit = options.limit ?? 2000;
  if (!isRecurring(event)) {
    const span = eventSpan(event, options.zone);
    return overlapsRange(span, options.from, options.to) ? [{ recurrenceId: null, event, start: span.start, end: span.end }] : [];
  }
  const start = parseLocal(event.start);
  if (!start) return [];
  const zone = event.showWithoutTime ? options.zone : eventZone(event, options.zone);
  // Generous wall-clock bounds (a day either side covers every zone offset),
  // widened by the longest span so long events that began earlier still show;
  // exact overlap is checked below.
  const lower = wallIn(options.from, zone) - longestSpan(event) - DAY_MS;
  const upper = wallIn(options.to, zone) + DAY_MS;
  const overrides = event.recurrenceOverrides ?? {};
  const base = stripRecurrence(event);
  const out: Instance[] = [];
  for (const id of seriesIds(event, start, lower, upper, { limit, zone })) {
    const patch = overrideFor(overrides, id);
    if (patch?.excluded === true) continue;
    const instance = instanceEvent(base, id, patch);
    const span = eventSpan(instance, options.zone);
    if (overlapsRange(span, options.from, options.to)) out.push({ recurrenceId: id, event: instance, start: span.start, end: span.end });
    if (out.length >= limit) break;
  }
  return out;
}

function overrideFor(overrides: Readonly<Record<string, EventPatch>>, id: LocalDateTime): EventPatch | undefined {
  return overrides[id] ?? Object.entries(overrides).find(([key]) => key.slice(0, 19) === id)?.[1];
}

/** A shallow copy without some keys. */
export function without<T extends object>(value: T, keys: readonly string[]): T {
  const skip = new Set(keys);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !skip.has(key))) as T;
}

/** The master without its repeat parts: what every occurrence starts from. */
export function stripRecurrence(event: CalendarEvent): CalendarEvent {
  return without(event, ['recurrenceRule', 'recurrenceRules', 'excludedRecurrenceRule', 'excludedRecurrenceRules', 'recurrenceOverrides']);
}

/** One occurrence as an event: the master moved to `recurrenceId`, with its override applied. */
export function instanceEvent(base: CalendarEvent, recurrenceId: LocalDateTime, patch?: EventPatch): CalendarEvent {
  const moved: CalendarEvent = { ...base, start: recurrenceId, recurrenceId };
  if (!patch) return moved;
  return applyPatch(moved, without(patch, ['excluded']));
}

/** The next occurrence starting at or after `after`, looking up to `horizonDays` ahead. */
export function nextInstance(event: CalendarEvent, after: number, zone: string, horizonDays = 400): Instance | null {
  const found = expand(event, { from: after, to: after + horizonDays * DAY_MS, zone, limit: 50 });
  return found.find((instance) => instance.start >= after) ?? null;
}

/** Weekday names in rule order, for byDay lists. */
export function byDayOf(days: readonly Weekday[]): NDay[] {
  return days.map((day) => ({ '@type': 'NDay', day }));
}
