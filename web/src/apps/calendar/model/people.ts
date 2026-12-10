// Participants: who I am in an event, answers (RSVP), organisers and counts.
import type { CalendarEvent, EventPatch, Participant, ParticipationStatus } from './types';

/** A participant's email address, lower-cased, from calendarAddress, sendTo or email. */
export function addressOf(participant: Participant | null | undefined): string | null {
  if (!participant) return null;
  const raw = participant.calendarAddress ?? participant.sendTo?.imip ?? participant.email ?? null;
  if (!raw) return null;
  return raw.replace(/^mailto:/i, '').trim().toLowerCase() || null;
}

export function mailto(address: string): string {
  return `mailto:${address.trim().toLowerCase()}`;
}

/** The organiser's address (lower-cased), or null when the event has none. */
export function organizerAddress(event: CalendarEvent): string | null {
  if (event.organizerCalendarAddress) return event.organizerCalendarAddress.replace(/^mailto:/i, '').toLowerCase();
  for (const participant of Object.values(event.participants ?? {})) if (participant.roles?.owner) return addressOf(participant);
  return null;
}

/** Whether the event is a meeting with other people. */
export function hasGuests(event: CalendarEvent): boolean {
  return Object.keys(event.participants ?? {}).length > 0;
}

/** My entry in the event's participants: its key and value, or null. */
export function findMe(event: CalendarEvent, mine: ReadonlySet<string>): { key: string; participant: Participant } | null {
  let fallback: { key: string; participant: Participant } | null = null;
  for (const [key, participant] of Object.entries(event.participants ?? {})) {
    const address = addressOf(participant);
    if (!address || !mine.has(address)) continue;
    // Stalwart adds a bare owner entry for the organiser; prefer the full attendee entry.
    if (participant.roles?.attendee || participant.participationStatus) return { key, participant };
    fallback ??= { key, participant };
  }
  return fallback;
}

/** I organise it (or it has no guests, so it is simply mine). */
export function iOrganize(event: CalendarEvent, mine: ReadonlySet<string>): boolean {
  if (!hasGuests(event)) return true;
  const organizer = organizerAddress(event);
  return organizer === null || mine.has(organizer);
}

/** My answer to an invitation, or null when I'm not a guest (or I organise it). */
export function myStatus(event: CalendarEvent, mine: ReadonlySet<string>): ParticipationStatus | null {
  if (iOrganize(event, mine)) return null;
  return findMe(event, mine)?.participant.participationStatus ?? 'needs-action';
}

/** The patch that records my answer; the server sends it to the organiser. */
export function rsvpPatch(key: string, status: ParticipationStatus, comment?: string | null): EventPatch {
  const patch: Record<string, unknown> = { [`participants/${key}/participationStatus`]: status };
  if (comment !== undefined) patch[`participants/${key}/participationComment`] = comment ? comment : null;
  return patch;
}

export interface AnswerCounts {
  readonly accepted: number;
  readonly tentative: number;
  readonly declined: number;
  readonly waiting: number;
  readonly total: number;
}

/** Answers from the guests (the organiser's own bare entry is left out). */
export function answerCounts(event: CalendarEvent): AnswerCounts {
  const counts = { accepted: 0, tentative: 0, declined: 0, waiting: 0, total: 0 };
  for (const participant of guests(event)) {
    counts.total += 1;
    switch (participant.participationStatus) {
      case 'accepted':
        counts.accepted += 1;
        break;
      case 'tentative':
        counts.tentative += 1;
        break;
      case 'declined':
        counts.declined += 1;
        break;
      default:
        counts.waiting += 1;
    }
  }
  return counts;
}

/** Guests worth listing: every participant with a name or an address, once per address. */
export function guests(event: CalendarEvent): Participant[] {
  const seen = new Set<string>();
  const out: Participant[] = [];
  const list = Object.values(event.participants ?? {});
  // Full entries first, so the organiser's bare duplicate is dropped.
  list.sort((a, b) => Number(Boolean(b.roles?.attendee || b.name)) - Number(Boolean(a.roles?.attendee || a.name)));
  for (const participant of list) {
    const address = addressOf(participant);
    const key = address ?? participant.name ?? '';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(participant);
  }
  return out;
}

export function isOptional(participant: Participant): boolean {
  return Boolean(participant.roles?.optional) && !participant.roles?.attendee;
}

/** A new guest entry. */
export function newGuest(address: string, name: string | null, optional = false): Participant {
  return {
    '@type': 'Participant',
    ...(name ? { name } : {}),
    calendarAddress: mailto(address),
    kind: 'individual',
    roles: optional ? { optional: true } : { attendee: true },
    participationStatus: 'needs-action',
    expectReply: true,
  };
}

/** The organiser's own entry, added when the first guest is invited. */
export function organizerEntry(address: string, name: string | null): Participant {
  return {
    '@type': 'Participant',
    ...(name ? { name } : {}),
    calendarAddress: mailto(address),
    kind: 'individual',
    roles: { owner: true, attendee: true },
    participationStatus: 'accepted',
  };
}

/** A key for a new participant that doesn't clash with the event's keys. */
export function participantKey(address: string, taken: ReadonlySet<string>): string {
  const base = address.split('@')[0]?.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 24) || 'guest';
  let key = base;
  let n = 2;
  while (taken.has(key)) {
    key = `${base}${n}`;
    n += 1;
  }
  return key;
}
