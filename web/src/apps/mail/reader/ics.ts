// Calendar invitations in mail (text/calendar parts and .ics files): read the
// iCalendar text (RFC 5545) into what the invitation card shows, and turn an
// event into a JSCalendar object (RFC 8984) for CalendarEvent/set. Pure, so
// it can be tested without a server.
import { toInstant, zonedParts, type PlainDate, type PlainTime } from '@lib/time';

export interface IcsTime {
  readonly date: PlainDate;
  /** Null for a whole day. */
  readonly time: PlainTime | null;
  readonly second: number;
  /** The IANA zone; 'Etc/UTC' for UTC times; null for floating times (the same wall time anywhere). */
  readonly zone: string | null;
}

export interface IcsPerson {
  readonly name: string;
  readonly email: string;
  /** ACCEPTED, DECLINED, TENTATIVE, NEEDS-ACTION… (attendees only). */
  readonly status: string | null;
}

export interface IcsEvent {
  readonly uid: string;
  readonly sequence: number;
  readonly status: string | null;
  readonly title: string;
  readonly description: string;
  /** Outlook's HTML description (X-ALT-DESC), shown through RichText. */
  readonly descriptionHtml: string | null;
  readonly location: string;
  readonly url: string | null;
  readonly start: IcsTime;
  readonly end: IcsTime | null;
  /** DURATION as written (ISO 8601), when there is no end. */
  readonly duration: string | null;
  readonly allDay: boolean;
  readonly organizer: IcsPerson | null;
  readonly attendees: readonly IcsPerson[];
  readonly rrule: string | null;
  /** Set on a change to one occurrence of a repeating event. */
  readonly recurrenceId: string | null;
}

export interface IcsCalendar {
  /** REQUEST (an invitation), CANCEL, REPLY, PUBLISH…; '' when the file doesn't say. */
  readonly method: string;
  readonly events: readonly IcsEvent[];
}

interface Prop {
  readonly name: string;
  readonly params: Readonly<Record<string, string>>;
  readonly value: string;
}

/** Split on a character outside double quotes. */
function splitOutside(text: string, by: string): string[] {
  const out: string[] = [];
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === '"') quoted = !quoted;
    else if (char === by && !quoted) {
      out.push(text.slice(start, index));
      start = index + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

function parseLine(line: string): Prop | null {
  let quoted = false;
  let colon = -1;
  for (let index = 0; index < line.length; index += 1) {
    const char = line.charAt(index);
    if (char === '"') quoted = !quoted;
    else if (char === ':' && !quoted) {
      colon = index;
      break;
    }
  }
  if (colon < 1) return null;
  const [name = '', ...rest] = splitOutside(line.slice(0, colon), ';');
  const params: Record<string, string> = {};
  for (const param of rest) {
    const at = param.indexOf('=');
    if (at > 0) params[param.slice(0, at).trim().toUpperCase()] = param.slice(at + 1).replace(/^"|"$/g, '');
  }
  return { name: name.trim().toUpperCase(), params, value: line.slice(colon + 1) };
}

/** TEXT values: \n, \, \; and \\ escapes. */
export function unescapeText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_whole, char: string) => (char === 'n' || char === 'N' ? '\n' : char));
}

/** Common Windows zone names (Outlook writes these) and their IANA zones. */
const WINDOWS_ZONES: Readonly<Record<string, string>> = {
  'pacific standard time': 'America/Los_Angeles',
  'mountain standard time': 'America/Denver',
  'us mountain standard time': 'America/Phoenix',
  'central standard time': 'America/Chicago',
  'eastern standard time': 'America/New_York',
  'atlantic standard time': 'America/Halifax',
  'alaskan standard time': 'America/Anchorage',
  'hawaiian standard time': 'Pacific/Honolulu',
  'e. south america standard time': 'America/Sao_Paulo',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'Atlantic/Reykjavik',
  'w. europe standard time': 'Europe/Berlin',
  'central europe standard time': 'Europe/Budapest',
  'central european standard time': 'Europe/Warsaw',
  'romance standard time': 'Europe/Paris',
  'gtb standard time': 'Europe/Bucharest',
  'fle standard time': 'Europe/Kyiv',
  'e. europe standard time': 'Europe/Chisinau',
  'turkey standard time': 'Europe/Istanbul',
  'russian standard time': 'Europe/Moscow',
  'israel standard time': 'Asia/Jerusalem',
  'egypt standard time': 'Africa/Cairo',
  'south africa standard time': 'Africa/Johannesburg',
  'arabian standard time': 'Asia/Dubai',
  'pakistan standard time': 'Asia/Karachi',
  'india standard time': 'Asia/Kolkata',
  'sri lanka standard time': 'Asia/Colombo',
  'nepal standard time': 'Asia/Kathmandu',
  'bangladesh standard time': 'Asia/Dhaka',
  'se asia standard time': 'Asia/Bangkok',
  'singapore standard time': 'Asia/Singapore',
  'china standard time': 'Asia/Shanghai',
  'tokyo standard time': 'Asia/Tokyo',
  'korea standard time': 'Asia/Seoul',
  'aus eastern standard time': 'Australia/Sydney',
  'new zealand standard time': 'Pacific/Auckland',
  utc: 'Etc/UTC',
  'coordinated universal time': 'Etc/UTC',
};

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** An IANA zone for a TZID: as written, a Windows name, or the tail of a path ("/mozilla.org/…/Europe/London"). */
export function zoneFor(tzid: string): string | null {
  const name = tzid.trim();
  if (!name) return null;
  const windows = WINDOWS_ZONES[name.toLowerCase()];
  if (windows) return windows;
  if (validZone(name)) return name;
  const parts = name.split('/').filter(Boolean);
  for (let take = Math.min(3, parts.length); take >= 2; take -= 1) {
    const tail = parts.slice(-take).join('/');
    if (validZone(tail)) return tail;
  }
  return null;
}

/** "+0530" → minutes east of UTC. */
function offsetOf(text: string): number | null {
  const match = /^([+-])(\d{2})(\d{2})/.exec(text.trim());
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === '-' ? -minutes : minutes;
}

const pad = (value: number, size = 2) => String(value).padStart(size, '0');

function fromUtc(ms: number): Omit<IcsTime, 'zone'> {
  const at = new Date(ms);
  return {
    date: { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() },
    time: { hour: at.getUTCHours(), minute: at.getUTCMinutes() },
    second: at.getUTCSeconds(),
  };
}

/** A DATE or DATE-TIME value with its TZID; unknown zones fall back to the file's own offset (as UTC). */
export function parseTime(prop: Prop, offsets: ReadonlyMap<string, number>): IcsTime | null {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(prop.value.trim());
  if (!match) return null;
  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  if (match[4] === undefined || prop.params.VALUE === 'DATE') return { date, time: null, second: 0, zone: null };
  const time = { hour: Number(match[4]), minute: Number(match[5]) };
  const second = Number(match[6] ?? 0);
  if (match[7]) return { date, time, second, zone: 'Etc/UTC' };
  const tzid = prop.params.TZID;
  if (!tzid) return { date, time, second, zone: null };
  const zone = zoneFor(tzid);
  if (zone) return { date, time, second, zone };
  const offset = offsets.get(tzid);
  if (offset === undefined) return { date, time, second, zone: null };
  return { ...fromUtc(Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute, second) - offset * 60_000), zone: 'Etc/UTC' };
}

function person(prop: Prop): IcsPerson {
  return {
    name: prop.params.CN ?? '',
    email: prop.value.replace(/^mailto:/i, '').trim(),
    status: prop.params.PARTSTAT ? prop.params.PARTSTAT.toUpperCase() : null,
  };
}

type Block = Map<string, Prop[]>;

function first(block: Block, name: string): Prop | undefined {
  return block.get(name)?.[0];
}

function eventOf(block: Block, offsets: ReadonlyMap<string, number>): IcsEvent | null {
  const startProp = first(block, 'DTSTART');
  const start = startProp ? parseTime(startProp, offsets) : null;
  if (!start) return null;
  const endProp = first(block, 'DTEND') ?? first(block, 'DUE');
  const text = (name: string) => unescapeText(first(block, name)?.value ?? '').trim();
  return {
    uid: text('UID'),
    sequence: Number.parseInt(first(block, 'SEQUENCE')?.value ?? '0', 10) || 0,
    status: first(block, 'STATUS')?.value.trim().toUpperCase() || null,
    title: text('SUMMARY'),
    description: text('DESCRIPTION'),
    descriptionHtml: (block.get('X-ALT-DESC') ?? []).find((prop) => /html/i.test(prop.params.FMTTYPE ?? ''))?.value ?? null,
    location: text('LOCATION'),
    url: first(block, 'URL')?.value.trim() || null,
    start,
    end: endProp ? parseTime(endProp, offsets) : null,
    duration: first(block, 'DURATION')?.value.trim() || null,
    allDay: start.time === null,
    organizer: first(block, 'ORGANIZER') ? person(first(block, 'ORGANIZER') as Prop) : null,
    attendees: (block.get('ATTENDEE') ?? []).map(person),
    rrule: first(block, 'RRULE')?.value.trim() || null,
    recurrenceId: first(block, 'RECURRENCE-ID')?.value.trim() || null,
  };
}

interface ParseState {
  readonly stack: string[];
  method: string;
  block: Block | null;
  zone: { id: string; offset: number | null } | null;
  readonly offsets: Map<string, number>;
  readonly blocks: Block[];
}

function begin(state: ParseState, kind: string): void {
  state.stack.push(kind);
  if (kind === 'VEVENT' && state.stack.length === 2) state.block = new Map();
  if (kind === 'VTIMEZONE') state.zone = { id: '', offset: null };
}

function end(state: ParseState): void {
  const kind = state.stack.pop();
  if (kind === 'VEVENT' && state.block && state.stack.length === 1) {
    state.blocks.push(state.block);
    state.block = null;
  }
  if (kind === 'VTIMEZONE' && state.zone) {
    if (state.zone.id && state.zone.offset !== null) state.offsets.set(state.zone.id, state.zone.offset);
    state.zone = null;
  }
}

function property(state: ParseState, prop: Prop): void {
  const where = state.stack.at(-1);
  const { block, zone } = state;
  if (where === 'VCALENDAR' && prop.name === 'METHOD') state.method = prop.value.trim().toUpperCase();
  else if (where === 'VEVENT' && block) block.set(prop.name, [...(block.get(prop.name) ?? []), prop]);
  else if (where === 'VTIMEZONE' && zone && prop.name === 'TZID') zone.id = prop.value.trim();
  // The standard offset stands for the zone (a guess only for zones Aird can't name).
  else if (where === 'STANDARD' && zone && prop.name === 'TZOFFSETTO') zone.offset = offsetOf(prop.value);
}

/** Read an iCalendar file: its METHOD and its events (the main ones first). */
export function parseIcs(source: string): IcsCalendar {
  const state: ParseState = { stack: [], method: '', block: null, zone: null, offsets: new Map(), blocks: [] };
  for (const line of source.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    const prop = parseLine(line);
    if (!prop) continue;
    if (prop.name === 'BEGIN') begin(state, prop.value.trim().toUpperCase());
    else if (prop.name === 'END') end(state);
    else property(state, prop);
  }
  const events = state.blocks.map((item) => eventOf(item, state.offsets)).filter((item): item is IcsEvent => item !== null);
  events.sort((a, b) => Number(a.recurrenceId !== null) - Number(b.recurrenceId !== null));
  return { method: state.method, events };
}

// ── To JSCalendar ────────────────────────────────────────────────────────

const localDateTime = (at: IcsTime): string => `${pad(at.date.year, 4)}-${pad(at.date.month)}-${pad(at.date.day)}T${pad(at.time?.hour ?? 0)}:${pad(at.time?.minute ?? 0)}:${pad(at.second)}`;

/** The moment an event time names (floating times in the given zone). */
export function instantOf(at: IcsTime, fallbackZone: string): number {
  const ms = toInstant(at.date, at.time ?? { hour: 0, minute: 0 }, at.zone ?? fallbackZone);
  return ms + at.second * 1000;
}

/** ISO 8601 duration for a number of minutes ("PT1H30M", "P2D" for whole days of an all-day event). */
export function durationText(minutes: number, wholeDays: boolean): string {
  if (wholeDays) return `P${Math.max(1, Math.round(minutes / 1440))}D`;
  if (minutes <= 0) return 'PT0S';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const h = hours ? `${hours}H` : '';
  const m = rest ? `${rest}M` : '';
  return `PT${h}${m}`;
}

/** How long the event lasts, as JSCalendar wants it. */
export function eventDuration(event: IcsEvent, zone: string): string {
  if (event.duration && /^P/.test(event.duration)) return event.duration;
  if (!event.end) return event.allDay ? 'P1D' : 'PT0S';
  const minutes = Math.round((instantOf(event.end, zone) - instantOf(event.start, zone)) / 60_000);
  return durationText(minutes, event.allDay);
}

const DAYS = new Set(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU']);

/** A simple RRULE as a JSCalendar recurrence rule (frequency, interval, count, until, days, month days, months). */
export function recurrenceOf(rrule: string, zone: string | null): Record<string, unknown> | null {
  const parts = new Map(rrule.split(';').map((part) => part.split('=', 2) as [string, string]).map(([key, value]) => [key.toUpperCase(), value ?? '']));
  const frequency = (parts.get('FREQ') ?? '').toLowerCase();
  if (!['yearly', 'monthly', 'weekly', 'daily', 'hourly', 'minutely', 'secondly'].includes(frequency)) return null;
  const rule: Record<string, unknown> = { '@type': 'RecurrenceRule', frequency };
  const interval = Number(parts.get('INTERVAL'));
  if (interval > 1) rule.interval = interval;
  const count = Number(parts.get('COUNT'));
  if (count > 0) rule.count = count;
  const until = parts.get('UNTIL');
  if (until) {
    const at = parseTime({ name: 'UNTIL', params: {}, value: until }, new Map());
    // JSCalendar's until is wall time in the event's zone; RRULE's is often UTC.
    if (at?.zone === 'Etc/UTC' && zone && zone !== 'Etc/UTC') rule.until = localDateTime({ ...zonedParts(instantOf(at, 'Etc/UTC'), zone), zone });
    else if (at) rule.until = localDateTime(at);
  }
  const byDay = (parts.get('BYDAY') ?? '').split(',').flatMap((item) => {
    const match = /^([+-]?\d{1,2})?([A-Z]{2})$/i.exec(item.trim());
    if (!match || !DAYS.has((match[2] ?? '').toUpperCase())) return [];
    return [{ '@type': 'NDay', day: (match[2] ?? '').toLowerCase(), ...(match[1] ? { nthOfPeriod: Number(match[1]) } : {}) }];
  });
  if (byDay.length) rule.byDay = byDay;
  const numbers = (key: string) => (parts.get(key) ?? '').split(',').map(Number).filter((value) => Number.isInteger(value) && value !== 0);
  if (numbers('BYMONTHDAY').length) rule.byMonthDay = numbers('BYMONTHDAY');
  if (numbers('BYMONTH').length) rule.byMonth = numbers('BYMONTH').map(String);
  if (numbers('BYSETPOS').length) rule.bySetPosition = numbers('BYSETPOS');
  return rule;
}

const STATUS: Readonly<Record<string, string>> = { CONFIRMED: 'confirmed', TENTATIVE: 'tentative', CANCELLED: 'cancelled' };

/**
 * The event as a JSCalendar Event for CalendarEvent/set. People are left out on
 * purpose: with an organizer and attendees the server would treat it as a
 * meeting and might send replies the person didn't ask for.
 */
export function toJsCalendar(event: IcsEvent, localZone: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    '@type': 'Event',
    uid: event.uid || `aird-${crypto.randomUUID()}`,
    title: event.title,
    start: localDateTime(event.start),
    timeZone: event.allDay ? null : event.start.zone,
    duration: eventDuration(event, localZone),
    showWithoutTime: event.allDay,
    sequence: event.sequence,
  };
  if (event.description) out.description = event.description;
  if (event.location) out.locations = { l1: { '@type': 'Location', name: event.location } };
  if (event.url && /^https?:/i.test(event.url)) out.links = { u1: { '@type': 'Link', href: event.url, rel: 'describedby' } };
  const status = STATUS[event.status ?? ''];
  if (status) out.status = status;
  const rule = event.rrule ? recurrenceOf(event.rrule, event.start.zone) : null;
  if (rule) out.recurrenceRules = [rule];
  return out;
}
