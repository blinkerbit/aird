// The editor's working copy of an event, and turning it back into JSCalendar:
// a whole new event, or only the properties that changed.
import type { TagColor } from '@contracts/wire.generated';
import { addDays, compareDates, daysBetween, toInstant, zonedParts } from '@lib/time';
import type { PlainDate, PlainTime } from '@lib/time';
import type { CalendarInfo, Slot } from './context';
import { newUid } from './model/edit';
import { descriptionText, isHtmlDescription } from './model/links';
import { addressOf, isOptional, mailto, newGuest, organizerAddress, participantKey } from './model/people';
import { eventZone, rulesOf, rulesProps } from './model/recur';
import { DAY_MS, durationMinutes, durationOfMinutes, endInstant, formatLocal, MINUTE_MS, parseDuration, parseLocal } from './model/time';
import type { Alert, CalendarEvent, EventLink, Participant, ParticipationStatus, RecurrenceRule } from './model/types';
import { cssColor, toneOf } from './model/colors';

export interface GuestDraft {
  /** Key in participants, for people already on the event. */
  readonly key: string | null;
  readonly address: string;
  readonly name: string;
  readonly optional: boolean;
  readonly status: ParticipationStatus;
  /** A room or a piece of equipment, which answers on its own. */
  readonly resource: boolean;
}

export interface AlertDraft {
  readonly id: string;
  /** Minutes before the start (negative: after). */
  readonly minutes: number;
  readonly action: 'display' | 'email';
}

export interface AttachmentDraft {
  readonly id: string;
  readonly title: string;
  readonly href?: string;
  readonly blobId?: string;
  readonly contentType?: string;
  readonly size?: number;
}

export interface Draft {
  readonly title: string;
  readonly allDay: boolean;
  readonly startDate: PlainDate;
  readonly startTime: PlainTime;
  /** For all-day events, the last day (inclusive). */
  readonly endDate: PlainDate;
  readonly endTime: PlainTime;
  /** The event's own zone; null keeps it floating (the same clock time everywhere). */
  readonly zone: string | null;
  /** `${account}/${calendarId}`. */
  readonly calendarKey: string;
  readonly location: string;
  readonly link: string;
  readonly description: string;
  readonly guests: readonly GuestDraft[];
  readonly rules: readonly RecurrenceRule[];
  readonly useDefaultAlerts: boolean;
  readonly alerts: readonly AlertDraft[];
  readonly color: TagColor | null;
  readonly free: boolean;
  readonly privacy: 'public' | 'private' | 'secret';
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
  readonly attachments: readonly AttachmentDraft[];
  readonly outOfOffice: boolean;
}

export const OUT_OF_OFFICE = 'out-of-office';

let counter = 0;
export function localId(prefix: string): string {
  counter += 1;
  return `${prefix}${Date.now().toString(36)}${counter}`;
}

/** A new event for a picked slot (times as the display zone reads them). */
export function newDraft(slot: Slot, zone: string, calendar: CalendarInfo | null): Draft {
  const start = zonedParts(slot.start, zone);
  const endMs = slot.allDay ? Math.max(slot.start, slot.end - 1) : slot.end;
  const end = zonedParts(endMs, zone);
  return {
    title: '',
    allDay: slot.allDay,
    startDate: start.date,
    startTime: slot.allDay ? { hour: 9, minute: 0 } : start.time,
    endDate: end.date,
    endTime: slot.allDay ? { hour: 10, minute: 0 } : end.time,
    zone,
    calendarKey: calendar?.key ?? '',
    location: '',
    link: '',
    description: '',
    guests: [],
    rules: [],
    useDefaultAlerts: true,
    alerts: [],
    color: null,
    free: slot.allDay,
    privacy: 'public',
    status: 'confirmed',
    attachments: [],
    outOfOffice: false,
  };
}

function alertMinutes(alert: Alert): number | null {
  const trigger = alert.trigger;
  if (!trigger || trigger['@type'] !== 'OffsetTrigger' || !('offset' in trigger)) return null;
  if ((trigger as { relativeTo?: string }).relativeTo === 'end') return null;
  const offset = parseDuration(trigger.offset);
  const minutes = Math.round((offset.days * DAY_MS + offset.ms) / MINUTE_MS);
  return offset.negative ? minutes : -minutes;
}

/** The editor's copy of an event (or one occurrence of it). */
export function draftOf(event: CalendarEvent, calendarKey: string, displayZone: string): Draft {
  const allDay = Boolean(event.showWithoutTime);
  const zone = allDay ? null : (event.timeZone ?? null);
  const readZone = eventZone(event, displayZone);
  const start = parseLocal(event.start) ?? { date: zonedParts(Date.now(), readZone).date, time: { hour: 9, minute: 0 }, second: 0 };
  const duration = parseDuration(event.duration);
  let endDate: PlainDate;
  let endTime: PlainTime;
  if (allDay) {
    const days = Math.max(1, duration.days + Math.ceil(duration.ms / DAY_MS));
    endDate = addDays(start.date, days - 1);
    endTime = { hour: 10, minute: 0 };
  } else {
    const end = zonedParts(endInstant(start, duration, readZone), readZone);
    endDate = end.date;
    endTime = end.time;
  }
  const organizer = organizerAddress(event);
  const guests: GuestDraft[] = [];
  for (const [key, participant] of Object.entries(event.participants ?? {})) {
    const address = addressOf(participant);
    if (!address) continue;
    if (address === organizer && !participant.roles?.attendee) continue;
    if (address === organizer && participant.roles?.owner && guests.some((guest) => guest.address === address)) continue;
    if (guests.some((guest) => guest.address === address)) continue;
    guests.push({
      key,
      address,
      name: participant.name ?? '',
      optional: isOptional(participant),
      status: participant.participationStatus ?? 'needs-action',
      resource: participant.kind === 'location' || participant.kind === 'resource',
    });
  }
  const alerts = alertDrafts(event.alerts);
  const attachments: AttachmentDraft[] = Object.entries(event.links ?? {})
    .filter(([, link]) => link.rel === 'enclosure' || link.blobId)
    .map(([id, link]) => ({ id, title: link.title ?? '', href: link.href, blobId: link.blobId, contentType: link.contentType, size: link.size }));
  const location = Object.values(event.locations ?? {})[0];
  const virtual = Object.values(event.virtualLocations ?? {})[0];
  // The organiser after the guests.
  guests.sort((a, b) => Number(a.address === organizer) - Number(b.address === organizer));
  return {
    title: event.title ?? '',
    allDay,
    startDate: start.date,
    startTime: allDay ? { hour: 9, minute: 0 } : start.time,
    endDate,
    endTime,
    zone,
    calendarKey,
    location: location?.name ?? '',
    link: virtual?.uri ?? '',
    description: descriptionText(event),
    guests,
    rules: [...rulesOf(event)],
    useDefaultAlerts: Boolean(event.useDefaultAlerts),
    alerts,
    color: toneOf(event.color),
    free: event.freeBusyStatus === 'free',
    privacy: event.privacy ?? 'public',
    status: event.status ?? 'confirmed',
    attachments,
    outOfOffice: Boolean(event.keywords?.[OUT_OF_OFFICE]),
  };
}

/** Start and end instants of a draft (all-day: midnight to midnight in `zone`). */
export function draftSpan(draft: Draft, displayZone: string): { start: number; end: number } {
  const zone = draft.zone ?? displayZone;
  if (draft.allDay) {
    return { start: toInstant(draft.startDate, { hour: 0, minute: 0 }, displayZone), end: toInstant(addDays(draft.endDate, 1), { hour: 0, minute: 0 }, displayZone) };
  }
  return { start: toInstant(draft.startDate, draft.startTime, zone), end: toInstant(draft.endDate, draft.endTime, zone) };
}

/** What's wrong with a draft, as a message key, or null. */
export function draftProblem(draft: Draft, displayZone: string): 'calendar.editor.endBeforeStart' | 'calendar.editor.noCalendar' | null {
  if (!draft.calendarKey) return 'calendar.editor.noCalendar';
  if (draft.allDay) return compareDates(draft.endDate, draft.startDate) < 0 ? 'calendar.editor.endBeforeStart' : null;
  const span = draftSpan(draft, displayZone);
  return span.end < span.start ? 'calendar.editor.endBeforeStart' : null;
}

// ---- back to JSCalendar ------------------------------------------------------


function durationText(draft: Draft, displayZone: string): string {
  if (draft.allDay) return `P${Math.max(1, daysBetween(draft.startDate, draft.endDate) + 1)}D`;
  const zone = draft.zone ?? displayZone;
  const minutes = Math.max(0, Math.round((toInstant(draft.endDate, draft.endTime, zone) - toInstant(draft.startDate, draft.startTime, zone)) / MINUTE_MS));
  return durationOfMinutes(minutes);
}

/** A reminder's offset from the start: minutes before (or, below zero, after). */
function offsetOf(minutes: number): string {
  if (minutes === 0) return 'PT0S';
  const length = durationOfMinutes(Math.abs(minutes), minutes % 1440 === 0);
  return minutes > 0 ? `-${length}` : length;
}

/** Alerts as JSCalendar wants them, from the editor's list (null when empty). */
export function alertsRecord(list: readonly AlertDraft[]): Record<string, Alert> | null {
  if (!list.length) return null;
  const out: Record<string, Alert> = {};
  for (const alert of list) {
    out[alert.id] = { '@type': 'Alert', action: alert.action, trigger: { '@type': 'OffsetTrigger', offset: offsetOf(alert.minutes), relativeTo: 'start' } };
  }
  return out;
}

/** The editor's list from JSCalendar alerts (offset alerts only). */
export function alertDrafts(alerts: Readonly<Record<string, Alert>> | null | undefined): AlertDraft[] {
  const out: AlertDraft[] = [];
  for (const [id, alert] of Object.entries(alerts ?? {})) {
    const minutes = alertMinutes(alert);
    if (minutes === null) continue;
    out.push({ id, minutes, action: alert.action === 'email' ? 'email' : 'display' });
  }
  return out.sort((a, b) => a.minutes - b.minutes);
}

function linksOf(draft: Draft, original: CalendarEvent | null): Record<string, EventLink> | null {
  const out: Record<string, EventLink> = {};
  // Keep links that aren't attachments.
  for (const [id, link] of Object.entries(original?.links ?? {})) if (!(link.rel === 'enclosure' || link.blobId)) out[id] = link;
  for (const item of draft.attachments) {
    const link: Record<string, unknown> = { '@type': 'Link', rel: 'enclosure', title: item.title };
    if (item.blobId) link.blobId = item.blobId;
    if (item.href) link.href = item.href;
    if (item.contentType) link.contentType = item.contentType;
    if (item.size !== undefined) link.size = item.size;
    out[item.id] = link;
  }
  return Object.keys(out).length ? out : null;
}

/** The organiser's entry: kept from the event, or made for me. */
function organizerEntries(before: Readonly<Record<string, Participant>>, organizer: string | null, me: { address: string; name: string } | null): Record<string, Participant> {
  const out: Record<string, Participant> = {};
  for (const [key, participant] of Object.entries(before)) if (addressOf(participant) === organizer) out[key] = participant;
  if (Object.keys(out).length || !organizer) return out;
  out[participantKey(organizer, new Set())] = {
    '@type': 'Participant',
    name: me?.name ?? '',
    calendarAddress: mailto(organizer),
    sendTo: { imip: mailto(organizer) },
    roles: { owner: true, attendee: true, chair: true },
    participationStatus: 'accepted',
    expectReply: false,
  };
  return out;
}

/** A guest's entry: the one already on the event (with the guest's role now), or a new one. */
function guestEntry(guest: GuestDraft, existing: Participant | undefined): Participant {
  if (existing) {
    const roles: Record<string, boolean> = { ...existing.roles };
    delete roles.optional;
    delete roles.attendee;
    roles[guest.optional ? 'optional' : 'attendee'] = true;
    return { ...existing, roles, ...(guest.resource ? { kind: 'location' } : {}) };
  }
  const fresh = newGuest(guest.address, guest.name || null, guest.optional);
  return guest.resource ? { ...fresh, kind: 'location' } : fresh;
}

/** Participants for the draft's guests, keeping entries already on the event. */
function participantsOf(draft: Draft, original: CalendarEvent | null, me: { address: string; name: string } | null): { participants: Record<string, Participant> | null; organizer: string | null } {
  if (!draft.guests.length) return { participants: null, organizer: null };
  const before = original?.participants ?? {};
  const organizer = (original && organizerAddress(original)) ?? me?.address ?? null;
  const out = organizerEntries(before, organizer, me);
  // Keys already in use: the organiser's and every guest's own.
  const taken = new Set([...Object.keys(out), ...draft.guests.flatMap((guest) => (guest.key ? [guest.key] : []))]);
  for (const guest of draft.guests) {
    if (guest.address === organizer) continue;
    const existing = guest.key ? before[guest.key] : undefined;
    const kept = existing && addressOf(existing) === guest.address ? existing : undefined;
    const key = guest.key && kept ? guest.key : participantKey(guest.address, taken);
    taken.add(key);
    out[key] = guestEntry(guest, kept);
  }
  return { participants: out, organizer };
}

export interface BuildContext {
  readonly displayZone: string;
  /** My address and name, for the organiser entry of a new meeting. */
  readonly me: { address: string; name: string } | null;
  /** A new event's uid, when it's needed before saving (references in its description name it). */
  readonly uid?: string;
}

/** Every property the editor controls, from the draft. */
export function eventProps(draft: Draft, original: CalendarEvent | null, ctx: BuildContext): Record<string, unknown> {
  const calendarId = draft.calendarKey.slice(draft.calendarKey.indexOf('/') + 1);
  const location = draft.location.trim();
  const link = draft.link.trim();
  const firstLocation = Object.entries(original?.locations ?? {})[0];
  const firstVirtual = Object.entries(original?.virtualLocations ?? {})[0];
  const { participants, organizer } = participantsOf(draft, original, ctx.me);
  const keywords = { ...(original?.keywords ?? {}) } as Record<string, boolean>;
  if (draft.outOfOffice) keywords[OUT_OF_OFFICE] = true;
  else delete keywords[OUT_OF_OFFICE];
  const props: Record<string, unknown> = {
    calendarIds: { [calendarId]: true },
    title: draft.title.trim(),
    description: draft.description,
    start: formatLocal(draft.startDate, draft.allDay ? { hour: 0, minute: 0 } : draft.startTime),
    timeZone: draft.allDay ? null : draft.zone,
    showWithoutTime: draft.allDay,
    duration: durationText(draft, ctx.displayZone),
    locations: location ? { [firstLocation?.[0] ?? 'l1']: { ...(firstLocation?.[1] ?? {}), '@type': 'Location', name: location } } : null,
    virtualLocations: link ? { [firstVirtual?.[0] ?? 'v1']: { ...(firstVirtual?.[1] ?? {}), '@type': 'VirtualLocation', uri: link } } : null,
    participants,
    ...rulesProps(draft.rules, original),
    useDefaultAlerts: draft.useDefaultAlerts,
    alerts: draft.useDefaultAlerts ? null : alertsRecord(draft.alerts),
    color: draft.color ? cssColor(draft.color) : null,
    freeBusyStatus: draft.free ? 'free' : 'busy',
    privacy: draft.privacy,
    status: draft.status,
    links: linksOf(draft, original),
    keywords: Object.keys(keywords).length ? keywords : null,
  };
  if (participants && organizer) props.organizerCalendarAddress = mailto(organizer);
  else if (!participants && original?.organizerCalendarAddress) props.organizerCalendarAddress = null;
  return props;
}

/** A complete new event. */
export function newEvent(draft: Draft, ctx: BuildContext): Record<string, unknown> {
  const props = eventProps(draft, null, ctx);
  const event: Record<string, unknown> = { '@type': 'Event', uid: ctx.uid || newUid() };
  for (const [key, value] of Object.entries(props)) if (value !== null && value !== '') event[key] = value;
  if (!event.title) event.title = '';
  return event;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

type SameCheck = (before: unknown, value: unknown, draft: Draft, original: CalendarEvent) => boolean;

/** Properties whose stored form differs from the editor's without the meaning changing. */
const SAME_AS: Readonly<Partial<Record<string, SameCheck>>> = {
  calendarIds: (_before, value, _draft, original) => Boolean(original.calendarIds?.[Object.keys(value as Record<string, boolean>)[0] ?? '']),
  // An HTML description is edited as its text.
  description: (_before, value, _draft, original) => descriptionText(original) === value,
  duration: (before, value, draft, original) => durationMinutes(before as string) === durationMinutes(value as string) && Boolean(original.showWithoutTime) === draft.allDay,
  start: (before, value) => typeof before === 'string' && before.slice(0, 19) === value,
  useDefaultAlerts: (before, value) => Boolean(before) === value,
  privacy: (before, value) => (before ?? 'public') === value,
  status: (before, value) => (before ?? 'confirmed') === value,
  freeBusyStatus: (before, value) => (before ?? 'busy') === value,
  color: (before, _value, draft) => toneOf(before as string) === draft.color,
};

/** Only what changed: a JMAP patch of top-level properties. */
export function changedProps(draft: Draft, original: CalendarEvent, ctx: BuildContext): Record<string, unknown> {
  const props = eventProps(draft, original, ctx);
  const stored = original as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    const before = stored[key];
    if (!SAME_AS[key]?.(before, value, draft, original) && !same(before, value)) out[key] = value;
  }
  // An HTML description that was edited is plain text now.
  if ('description' in out && isHtmlDescription(original)) out.descriptionContentType = 'text/plain';
  return out;
}

/** Guests added since the original (they'll get an invitation). */
export function addedGuests(draft: Draft, original: CalendarEvent | null): string[] {
  const before = new Set(Object.values(original?.participants ?? {}).map(addressOf));
  return draft.guests.filter((guest) => !before.has(guest.address)).map((guest) => guest.address);
}

export function guestDraft(address: string, name: string): GuestDraft {
  return { key: null, address: address.trim().toLowerCase(), name, optional: false, status: 'needs-action', resource: false };
}

/** Times in a draft moved to a picked instant, keeping the length. */
export function moveDraftTo(draft: Draft, start: number, displayZone: string): Draft {
  const zone = draft.zone ?? displayZone;
  const span = draftSpan(draft, displayZone);
  const length = span.end - span.start;
  const from = zonedParts(start, zone);
  const to = zonedParts(start + length, zone);
  return { ...draft, startDate: from.date, startTime: from.time, endDate: to.date, endTime: to.time };
}

/** A draft's length in minutes (for suggestions). */
export function draftMinutes(draft: Draft, displayZone: string): number {
  const span = draftSpan(draft, displayZone);
  return Math.max(15, Math.round((span.end - span.start) / MINUTE_MS));
}


