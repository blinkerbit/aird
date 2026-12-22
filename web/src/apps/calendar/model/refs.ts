// References in event descriptions. A description is stored as other calendar
// apps (and Stalwart's invitations) can read it: every reference written out
// as text and a link, "Budget sync (event) <https://…/r/event/…>" or
// "@Ravi <https://…/r/person/ravi>" (linkRefsInText from '@lib/refs/mail').
// Aird reads such a description back as tokens, so it shows chips and the
// editor shows the token again:
//
//   unlinkRefs('Agenda: Budget (event) <https://aird.example/r/event/budget-ab12>', titleOf)
//     → 'Agenda: !!budget-ab12'
//
// It reverses exactly what linkRefsInText writes; a label someone changed in
// another app is found as well as it can be (see unlinkRefs). Also here: what
// an event's read-only copy holds (its snapshot) and its reference targets
// ('<eventId>' for a whole event, '<eventId>/<recurrenceId>' for one time).
import type { RefKind, RefToken } from '@contracts/refs';
import type { MessageKey } from '@contracts/ui';
import { t } from '@lib/i18n';
import { refFromHref } from '@lib/refs/mail';
import { findTokens, tokenText } from '@lib/refs/parse';
import { formatter, zonedParts } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { descriptionText, placeName } from './links';
import { addressOf, guests } from './people';
import { eventSpan, expand } from './recur';
import type { Instance } from './recur';
import { DAY_MS } from './time';
import type { CalendarEvent, LocalDateTime } from './types';

/** The words linkRefsInText puts in brackets, in English (a description may come from someone using another language). */
const ENGLISH_WORDS: Readonly<Record<RefKind, string>> = {
  person: 'person',
  group: 'group',
  tag: 'tag',
  list: 'list',
  line: 'list line',
  poll: 'poll',
  meet: 'meeting',
  mail: 'email',
  event: 'event',
  file: 'file',
  contact: 'contact',
};

/** A label found by the fallbacks is at most this long (one line's worth). */
const LABEL_MAX = 200;
/** Where a label written by someone else may start, on its line. */
const SEPARATORS = [': ', '; ', ', ', ' - ', ' – ', '• '];
/** An address in angle brackets, as linkRefsInText writes the link. */
const LINK_RE = /<(https?:\/\/[^\s<>]+)>/g;

/** A reference's current title, when known ('' or null: unknown). */
export type TitleOf = (token: RefToken) => string | null | undefined;

function isPerson(kind: RefKind): boolean {
  return kind === 'person' || kind === 'contact';
}

function wordsFor(kind: RefKind): string[] {
  const local = t(`core.refs.word.${kind}` as MessageKey);
  return [...new Set([local, ENGLISH_WORDS[kind]].filter((word) => word && !word.startsWith('core.')))];
}

/** The reference a link in a description stands for: only Aird's own /r/ links (plain links stay links). */
function linkToken(url: string, origins: readonly string[] | undefined): RefToken | null {
  const found = refFromHref(url, origins);
  if (!found?.token) return null;
  try {
    if (!new URL(found.url).pathname.startsWith('/r/')) return null;
  } catch {
    return null;
  }
  return found.token;
}

/** Where the label before a link may start at the earliest: its line, after any link before it. */
function lineStart(text: string, at: number, floor: number): number {
  return Math.max(text.lastIndexOf('\n', at - 1) + 1, floor);
}

/** '@Name' at a word start on the line, for people. */
function personLabel(before: string, from: number): number | null {
  for (let at = before.length - 1; at >= from && before.length - at <= LABEL_MAX; at -= 1) {
    if (before.charAt(at) !== '@') continue;
    if (at === from || /[\s([{"']/.test(before.charAt(at - 1))) return at;
  }
  return null;
}

/** 'Title (word)' back to the nearest separator on the line, for everything else. */
function wordLabel(before: string, from: number, kind: RefKind): number | null {
  for (const word of wordsFor(kind)) {
    const tail = `(${word})`;
    if (!before.endsWith(tail)) continue;
    const head = before.slice(0, before.length - tail.length);
    let start = from;
    for (const separator of SEPARATORS) {
      const at = head.lastIndexOf(separator);
      if (at >= from) start = Math.max(start, at + separator.length);
    }
    while (start < head.length && /\s/.test(head.charAt(start))) start += 1;
    if (head.length - start > LABEL_MAX) start = head.length - LABEL_MAX;
    return start;
  }
  return null;
}

/** Where the label before a link starts (it ends with the space before '<'), or null when there's none to take. */
function labelStart(before: string, from: number, token: RefToken, title: string): number | null {
  if (!before.endsWith(' ')) return null;
  const text = before.slice(0, -1);
  let exact: string[] = [];
  if (title) exact = isPerson(token.kind) ? [`@${title}`] : wordsFor(token.kind).map((word) => `${title} (${word})`);
  for (const label of [...exact, tokenText(token)]) {
    if (text.endsWith(label) && text.length - label.length >= from) return text.length - label.length;
  }
  return isPerson(token.kind) ? personLabel(text, from) : wordLabel(text, from, token.kind);
}

/**
 * A description with each written-out reference ('Title (event) <…/r/event/…>',
 * '@Name <…/r/person/…>', '!!name <…>') back as its token. The label is found
 * by the title the reference has now, or as written ('!!name'); a renamed one
 * by '@' for people or by '(word)' back to the nearest ': ', '; ', ', ', ' - ',
 * ' – ', '• ', link or line start. When no label is found only the link becomes
 * the token. Ordinary links, and references written as text only (deleted
 * ones), stay as they are.
 */
export function unlinkRefs(text: string, titleOf?: TitleOf, origins?: readonly string[]): string {
  const source = String(text ?? '');
  if (!source.includes('/r/')) return source;
  let out = '';
  let last = 0;
  for (const match of source.matchAll(LINK_RE)) {
    const at = match.index ?? 0;
    const token = linkToken(match[1] ?? '', origins);
    if (!token) continue;
    const before = source.slice(0, at);
    const from = lineStart(source, at, last);
    const start = labelStart(before, from, token, titleOf?.(token)?.trim() ?? '');
    const cut = start ?? at;
    const lead = cut > 0 && !/[\s([{"']/.test(source.charAt(cut - 1)) ? ' ' : '';
    out += source.slice(last, cut) + lead + tokenText(token);
    last = at + match[0].length;
  }
  return out + source.slice(last);
}

/** Whether a description has references written out as links (worth reading back). */
export function hasRefLinks(text: string, origins?: readonly string[]): boolean {
  if (!text.includes('/r/')) return false;
  for (const match of text.matchAll(LINK_RE)) if (linkToken(match[1] ?? '', origins)) return true;
  return false;
}

/** The tokens written in a description (once each). */
export function descriptionTokens(text: string): RefToken[] {
  const seen = new Set<string>();
  const out: RefToken[] = [];
  for (const token of findTokens(text)) {
    const key = `${token.kind}:${token.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: token.kind, name: token.name });
  }
  return out;
}

// ---- references to events ------------------------------------------------------------

/** What a reference to an event points at: the whole event, or one time of a repeat. */
export interface EventTarget {
  readonly eventId: string;
  readonly recurrenceId: LocalDateTime | null;
}

const RECURRENCE_ID = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

/** '<eventId>' or '<eventId>/<recurrenceId>' (JMAP ids never hold '/'). */
export function eventTarget(id: string): EventTarget {
  const slash = id.indexOf('/');
  if (slash < 0) return { eventId: id, recurrenceId: null };
  const recurrenceId = id.slice(slash + 1);
  return { eventId: id.slice(0, slash), recurrenceId: RECURRENCE_ID.test(recurrenceId) ? recurrenceId : null };
}

export function targetId(target: EventTarget): string {
  return target.recurrenceId ? `${target.eventId}/${target.recurrenceId}` : target.eventId;
}

/** "Mon 22 Dec": the day of one time of a repeat, for its reference's title. */
export function occurrenceDay(start: number, zone: string, locale: string): string {
  return formatter(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: zone }).format(start);
}

/** "Standup (Mon 22 Dec)": a reference to one time of a repeat. */
export function occurrenceTitle(title: string, start: number, zone: string, locale: string): string {
  return `${title || t('calendar.untitled')} (${occurrenceDay(start, zone, locale)})`;
}

/** A person on the copy: name, address and answer. */
export interface SnapshotPerson {
  readonly name?: string;
  readonly email?: string;
  readonly status?: string;
}

/** The read-only copy of an event for the people of a place (POST /api/refs/shares `snapshot`). */
export interface EventSnapshot {
  readonly title: string;
  /** An instant ('2026-12-18T10:00:00.000Z'), or a day ('2026-12-18') for all-day events. */
  readonly start: string;
  /** Exclusive: the instant it ends, or the day after the last day. */
  readonly end: string;
  /** The event's own zone ('' for floating and all-day events). */
  readonly timeZone: string;
  readonly location: string;
  readonly description: string;
  readonly attendees: readonly SnapshotPerson[];
  /** Set by the server once the event moved: the start the copy had first. */
  readonly movedFrom?: string;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayKey = (date: PlainDate) => `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;

/**
 * The copy of `event` (as one occurrence is, when `span` is that occurrence's).
 * All-day events are days, read in `zone` (floating: the same days everywhere).
 */
export function eventSnapshot(event: CalendarEvent, span: { start: number; end: number } | null, zone: string): EventSnapshot {
  const allDay = Boolean(event.showWithoutTime);
  const times = span ?? eventSpan(event, allDay ? 'UTC' : zone);
  let start: string;
  let end: string;
  if (allDay) {
    // An all-day event's span runs midnight to midnight in the zone it was read in: its days, wherever that is.
    const first = span ? dayKey(zonedParts(span.start, zone).date) : (event.start ?? '').slice(0, 10);
    const days = Math.max(1, Math.round((times.end - times.start) / DAY_MS));
    start = first;
    end = isoDay(Date.parse(`${first}T00:00:00Z`) + days * DAY_MS);
  } else {
    start = new Date(times.start).toISOString();
    end = new Date(Math.max(times.start, times.end)).toISOString();
  }
  const attendees: SnapshotPerson[] = guests(event).map((person) => {
    const email = addressOf(person) ?? undefined;
    return {
      ...(person.name ? { name: person.name } : {}),
      ...(email ? { email } : {}),
      ...(person.participationStatus ? { status: person.participationStatus } : {}),
    };
  });
  return {
    title: event.title ?? '',
    start,
    end,
    timeZone: allDay ? '' : (event.timeZone ?? ''),
    location: placeName(event),
    description: descriptionText(event),
    attendees,
  };
}

/** Whether a copy's start is a day (an all-day event) rather than an instant. */
export function isDayOnly(value: string | undefined): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** A copy's times as instants (days as UTC midnights: show them in UTC) and whether it's all day. */
export function snapshotSpan(snapshot: Pick<EventSnapshot, 'start' | 'end'>): { start: number; end: number; allDay: boolean } | null {
  const allDay = isDayOnly(snapshot.start);
  const start = Date.parse(allDay ? `${snapshot.start}T00:00:00Z` : snapshot.start);
  if (!Number.isFinite(start)) return null;
  const parsedEnd = Date.parse(isDayOnly(snapshot.end) ? `${snapshot.end}T00:00:00Z` : snapshot.end);
  const fallback = allDay ? start + DAY_MS : start;
  const end = Number.isFinite(parsedEnd) ? Math.max(start, parsedEnd) : fallback;
  return { start, end, allDay };
}

/**
 * One time of a repeat, by its recurrence id (also when it was moved far away),
 * or null when it was removed or never was.
 */
export function instanceAt(event: CalendarEvent, recurrenceId: LocalDateTime, zone: string): Instance | null {
  const override = event.recurrenceOverrides?.[recurrenceId];
  if (override?.excluded === true) return null;
  const at = typeof override?.start === 'string' ? override.start : recurrenceId;
  const around = Date.parse(`${at.slice(0, 19)}Z`);
  if (!Number.isFinite(around)) return null;
  const found = expand(event, { from: around - 2 * DAY_MS, to: around + 2 * DAY_MS, zone, limit: 200 });
  return found.find((instance) => instance.recurrenceId === recurrenceId) ?? null;
}
