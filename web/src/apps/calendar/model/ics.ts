// iCalendar (RFC 5545) export of JSCalendar events: one event, or a whole
// calendar. Import goes the other way through the server (CalendarEvent/parse).
import { applyPatch } from '@engine';
import { instanceEvent, rulesOf, stripRecurrence } from './recur';
import { instantOf, parseDuration, parseLocal, validZone } from './time';
import { descriptionText } from './links';
import type { Alert, CalendarEvent, LocalDateTime, NDay, Participant, RecurrenceRule } from './types';

const encoder = new TextEncoder();

/** Fold a content line at 75 octets without splitting a UTF-8 character. */
export function foldLine(line: string): string {
  if (encoder.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let current = '';
  let size = 0;
  const limit = () => (parts.length === 0 ? 75 : 74);
  for (const char of line) {
    const bytes = encoder.encode(char).length;
    if (size + bytes > limit()) {
      parts.push(current);
      current = '';
      size = 0;
    }
    current += char;
    size += bytes;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

export function escapeText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function paramValue(text: string): string {
  const clean = text.replace(/["\r\n]/g, '');
  return /[;:,]/.test(clean) ? `"${clean}"` : clean;
}

const compact = (local: string) => local.slice(0, 19).replace(/[-:]/g, '');

function utcStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
}

function dateTimeLine(name: string, local: string, zone: string | null, allDay: boolean): string {
  if (allDay) return `${name};VALUE=DATE:${compact(local).slice(0, 8)}`;
  if (zone === 'UTC' || zone === 'Etc/UTC') return `${name}:${compact(local)}Z`;
  return zone ? `${name};TZID=${zone}:${compact(local)}` : `${name}:${compact(local)}`;
}

const NTH = (n: number | undefined) => (n ? String(n) : '');

type RuleList = 'byMonthDay' | 'byMonth' | 'byYearDay' | 'byWeekNo' | 'byHour' | 'byMinute' | 'bySecond' | 'bySetPosition';

/** RRULE parts that are plain lists, in the order they're written. */
const RULE_LISTS: readonly (readonly [string, RuleList])[] = [
  ['BYMONTHDAY', 'byMonthDay'],
  ['BYMONTH', 'byMonth'],
  ['BYYEARDAY', 'byYearDay'],
  ['BYWEEKNO', 'byWeekNo'],
  ['BYHOUR', 'byHour'],
  ['BYMINUTE', 'byMinute'],
  ['BYSECOND', 'bySecond'],
  ['BYSETPOS', 'bySetPosition'],
];

function untilText(until: LocalDateTime, zone: string | null, allDay: boolean): string {
  if (allDay) return compact(until).slice(0, 8);
  if (zone) return utcStamp(instantOf(until, zone, zone));
  return compact(until);
}

const nthDayText = (nd: NDay) => NTH(nd.nthOfPeriod) + nd.day.toUpperCase();

export function ruleText(rule: RecurrenceRule, zone: string | null, allDay: boolean): string {
  const parts = [`FREQ=${rule.frequency.toUpperCase()}`];
  if (rule.interval && rule.interval > 1) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.count) parts.push(`COUNT=${rule.count}`);
  if (rule.until) parts.push(`UNTIL=${untilText(rule.until, zone, allDay)}`);
  if (rule.byDay?.length) parts.push(`BYDAY=${rule.byDay.map(nthDayText).join(',')}`);
  for (const [name, key] of RULE_LISTS) {
    const list = rule[key];
    if (list?.length) parts.push(`${name}=${list.join(',')}`);
  }
  if (rule.firstDayOfWeek && rule.firstDayOfWeek !== 'mo') parts.push(`WKST=${rule.firstDayOfWeek.toUpperCase()}`);
  return parts.join(';');
}

const PARTSTAT: Readonly<Record<string, string>> = {
  'needs-action': 'NEEDS-ACTION',
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
  delegated: 'DELEGATED',
};

function roleOf(participant: Participant): string {
  if (participant.roles?.optional && !participant.roles.attendee) return 'OPT-PARTICIPANT';
  return participant.roles?.chair ? 'CHAIR' : 'REQ-PARTICIPANT';
}

function attendeeLine(participant: Participant): string | null {
  const address = participant.calendarAddress ?? participant.sendTo?.imip ?? (participant.email ? `mailto:${participant.email}` : null);
  if (!address) return null;
  const params = [`CN=${paramValue(participant.name ?? address.replace(/^mailto:/i, ''))}`];
  params.push(`ROLE=${roleOf(participant)}`);
  params.push(`PARTSTAT=${PARTSTAT[participant.participationStatus ?? 'needs-action'] ?? 'NEEDS-ACTION'}`);
  if (participant.expectReply) params.push('RSVP=TRUE');
  return `ATTENDEE;${params.join(';')}:${address}`;
}

/** A UTCDateTime as iCalendar's basic UTC form. */
const utcText = (stamp: string) => `${stamp.replace(/[-:]/g, '').slice(0, 15)}Z`;

function triggerOf(alert: Alert): string | null {
  const trigger = alert.trigger as { '@type': string; offset?: string; relativeTo?: string; when?: string };
  if (trigger['@type'] === 'OffsetTrigger' && trigger.offset) {
    return trigger.relativeTo === 'end' ? `TRIGGER;RELATED=END:${trigger.offset}` : `TRIGGER:${trigger.offset}`;
  }
  if (trigger['@type'] === 'AbsoluteTrigger' && trigger.when) return `TRIGGER;VALUE=DATE-TIME:${utcText(trigger.when)}`;
  return null;
}

function whenLines(event: CalendarEvent, zone: string | null, allDay: boolean, recurrenceId?: string): string[] {
  const lines = [dateTimeLine('DTSTART', event.start ?? '', zone, allDay)];
  if (recurrenceId) lines.push(dateTimeLine('RECURRENCE-ID', recurrenceId, zone, allDay));
  if (allDay) lines.push(`DURATION:P${Math.max(1, parseDuration(event.duration).days)}D`);
  else if (event.duration) lines.push(`DURATION:${event.duration}`);
  return lines;
}

function textLines(event: CalendarEvent): string[] {
  const lines: string[] = [];
  if (event.title) lines.push(`SUMMARY:${escapeText(event.title)}`);
  const notes = descriptionText(event);
  if (notes) lines.push(`DESCRIPTION:${escapeText(notes)}`);
  const place = Object.values(event.locations ?? {})[0]?.name;
  if (place) lines.push(`LOCATION:${escapeText(place)}`);
  const online = Object.values(event.virtualLocations ?? {})[0]?.uri;
  const link = online ?? Object.values(event.links ?? {}).find((l) => l.href)?.href;
  if (link) lines.push(`URL:${link}`);
  return lines;
}

const CLASS_OF: Readonly<Record<string, string>> = { private: 'PRIVATE', secret: 'CONFIDENTIAL' };

function stateLines(event: CalendarEvent): string[] {
  const lines: string[] = [];
  if (event.status) lines.push(`STATUS:${event.status.toUpperCase()}`);
  if (event.freeBusyStatus === 'free') lines.push('TRANSP:TRANSPARENT');
  const privacy = CLASS_OF[event.privacy ?? ''];
  if (privacy) lines.push(`CLASS:${privacy}`);
  if (typeof event.sequence === 'number') lines.push(`SEQUENCE:${event.sequence}`);
  return lines;
}

function peopleLines(event: CalendarEvent): string[] {
  const lines: string[] = [];
  if (event.organizerCalendarAddress) lines.push(`ORGANIZER:${event.organizerCalendarAddress}`);
  for (const participant of Object.values(event.participants ?? {})) {
    if (participant.roles?.owner && !participant.roles.attendee && !participant.name) continue;
    const line = attendeeLine(participant);
    if (line) lines.push(line);
  }
  return lines;
}

function exdateLine(ids: readonly string[], zone: string | null, allDay: boolean): string {
  if (allDay) return `EXDATE;VALUE=DATE:${ids.map((id) => compact(id).slice(0, 8)).join(',')}`;
  const values = ids.map((id) => compact(id));
  if (zone === 'UTC' || zone === 'Etc/UTC') {
    const utc = values.map((value) => `${value}Z`).join(',');
    return `EXDATE:${utc}`;
  }
  return zone ? `EXDATE;TZID=${zone}:${values.join(',')}` : `EXDATE:${values.join(',')}`;
}

function repeatLines(event: CalendarEvent, zone: string | null, allDay: boolean): string[] {
  const lines = rulesOf(event).map((rule) => `RRULE:${ruleText(rule, zone, allDay)}`);
  const excluded = Object.entries(event.recurrenceOverrides ?? {})
    .filter(([, patch]) => patch.excluded === true)
    .map(([id]) => id);
  if (excluded.length) lines.push(exdateLine(excluded, zone, allDay));
  return lines;
}

function alarmLines(event: CalendarEvent): string[] {
  const lines: string[] = [];
  const title = escapeText(event.title ?? '');
  for (const alert of Object.values(event.alerts ?? {})) {
    const trigger = triggerOf(alert);
    if (!trigger) continue;
    const email = alert.action === 'email';
    lines.push('BEGIN:VALARM', `ACTION:${email ? 'EMAIL' : 'DISPLAY'}`, trigger, `DESCRIPTION:${title}`);
    if (email) lines.push(`SUMMARY:${title}`);
    lines.push('END:VALARM');
  }
  return lines;
}

function stampLines(event: CalendarEvent): string[] {
  const lines: string[] = [];
  if (event.created) lines.push(`CREATED:${utcText(event.created)}`);
  if (event.updated) lines.push(`LAST-MODIFIED:${utcText(event.updated)}`);
  return lines;
}

function veventLines(event: CalendarEvent, now: number, recurrenceId?: string): string[] {
  const zone = event.showWithoutTime ? null : validZone(event.timeZone);
  const allDay = Boolean(event.showWithoutTime);
  return [
    'BEGIN:VEVENT',
    `UID:${event.uid ?? event.id}`,
    `DTSTAMP:${utcStamp(now)}`,
    ...whenLines(event, zone, allDay, recurrenceId),
    ...textLines(event),
    ...stateLines(event),
    ...peopleLines(event),
    ...(recurrenceId ? [] : repeatLines(event, zone, allDay)),
    ...alarmLines(event),
    ...stampLines(event),
    'END:VEVENT',
  ];
}

/** The VEVENTs for an event: the series, then each changed occurrence. */
function eventBlocks(event: CalendarEvent, now: number): string[] {
  const lines = veventLines(event, now);
  const master = stripRecurrence(event);
  for (const [id, patch] of Object.entries(event.recurrenceOverrides ?? {})) {
    if (patch.excluded === true) continue;
    const instance = instanceEvent(master, id.slice(0, 19), patch);
    lines.push(...veventLines(applyPatch(instance, {}), now, id.slice(0, 19)));
  }
  return lines;
}

export function toIcs(events: readonly CalendarEvent[], options: { name?: string; method?: 'PUBLISH' | 'REQUEST'; now?: number } = {}): string {
  const now = options.now ?? Date.now();
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Aird//Calendar//EN', 'CALSCALE:GREGORIAN', `METHOD:${options.method ?? 'PUBLISH'}`];
  if (options.name) lines.push(`X-WR-CALNAME:${escapeText(options.name)}`);
  for (const event of events) lines.push(...eventBlocks(event, now));
  lines.push('END:VCALENDAR');
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

/** A file name for an export. */
export function icsName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 60) || 'calendar';
  return `${base}.ics`;
}

/** "Add to Google Calendar" style links for one event (start/end instants). */
export function googleLink(event: CalendarEvent, start: number, end: number): string {
  const stamp = (ms: number) => utcStamp(ms);
  const params = new URLSearchParams({ action: 'TEMPLATE', text: event.title ?? '', dates: `${stamp(start)}/${stamp(end)}` });
  if (event.description) params.set('details', descriptionText(event));
  const place = Object.values(event.locations ?? {})[0]?.name;
  if (place) params.set('location', place);
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

/** Whether a LocalDateTime string looks valid (for imported data). */
export function isLocal(text: unknown): text is string {
  return typeof text === 'string' && parseLocal(text) !== null;
}
