// Meet's server API (aird/plugins/meet/handlers.py): meetings, the session
// that joins one, and the people and tags the edit dialog offers. Answers are
// read defensively, so a missing field never breaks a screen.
import { getEngine, isEngineError } from '@engine';
import type { SealedPush } from '@lib/e2ee/types';
import { looksSealed, openTitle, openTitles } from './sealed';

export type Visibility = 'public' | 'private';

/** Meet now, tied to a calendar event, or made by a booking page. */
export type MeetingKind = 'now' | 'scheduled' | 'booking';

/** The server's `state` (docs/meetings-api.md): a call running, before the start, the link works, or it no longer does. */
export type MeetingStatus = 'in_call' | 'upcoming' | 'ready' | 'past';

/** What deleting did to the meeting's calendar event. */
export type CalendarOutcome = 'deleted' | 'not_found' | 'failed' | 'none';

/** A meeting as GET /api/meet lists it. */
export interface Meeting {
  readonly id: string;
  readonly slug: string;
  readonly organizer: string;
  readonly title: string;
  readonly visibility: Visibility;
  /** 'now' when the server doesn't say (older servers had only that). */
  readonly kind: MeetingKind;
  /** Null from servers that don't send it: worked out from the other fields. */
  readonly state: MeetingStatus | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** A repeating event with no end: the link works while the event exists. */
  readonly noExpiry: boolean;
  readonly endedAt: string;
  /** The server's view when it answered: the link works. */
  readonly live: boolean;
  /** A call is running in it now, with this many people. */
  readonly inCall: boolean;
  readonly peopleInCall: number;
  /** Scheduled and booked meetings: the event's start and end ('' when not known). */
  readonly startsAt: string;
  readonly endsAt: string;
  readonly lastUsedAt: string;
  /** A calendar event holds this meeting's link. */
  readonly calendarEvent: boolean;
  /** The organiser may delete it; null when the server doesn't say. */
  readonly canDelete: boolean | null;
  readonly joinPath: string;
  /** End-to-end: the title is sealed in the space meet:<id> (data/sealed.ts opens it into `title`). */
  readonly e2e: boolean;
  /** The sealed title as the server keeps it; '' when the title is plain. */
  readonly sealedTitle: string;
  /** Sealed, and this device couldn't open it (`title` then says so). */
  readonly locked: boolean;
  /** Made end-to-end without its title, which the organiser's device sends next. */
  readonly titlePending: boolean;
}

/** GET /api/meet/{id}: who may open it, its chat, and (for the organiser) its tags. */
export interface MeetingDetail extends Meeting {
  /** Usernames, the organiser included, when the meeting is private. */
  readonly participants: readonly string[];
  /** The organiser's own tags on it; absent for everyone else. */
  readonly tagIds: readonly number[] | null;
  /** The meeting's chat, when chat is on. */
  readonly conversationId: string;
}

export interface MeetingDraft {
  readonly title: string;
  readonly visibility: Visibility;
  readonly participants: readonly string[];
  /** Left out: keep it (edit) or let the server name it (new). */
  readonly slug?: string;
  readonly tagIds?: readonly number[];
}

/** When a scheduled meeting is, and who to invite. The server makes the calendar event. */
export interface Schedule {
  /** Milliseconds since the epoch. */
  readonly start: number;
  readonly end: number;
  readonly timeZone: string;
  /** Aird usernames and email addresses. */
  readonly guests: readonly string[];
  /** Email the guests an invitation. */
  readonly notify: boolean;
}

/** POST /api/meet/{id}/token: what the call engine needs to join the room. */
export interface JoinSession {
  readonly url: string;
  readonly token: string;
  readonly room: string;
  readonly conversationId: string;
  /** The call is end-to-end (docs/build-notes/e2ee-built-H.md): the space's newest epoch. Only with the e2ee flag on. */
  readonly e2ee?: { readonly epoch: number };
}

export interface PersonMatch {
  readonly username: string;
  readonly name: string;
}

type Raw = Readonly<Record<string, unknown>>;

function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as readonly unknown[]) : [];
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** `value` when it is one of `allowed`, else null. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return allowed.find((item) => item === value) ?? null;
}

const KINDS: readonly MeetingKind[] = ['now', 'scheduled', 'booking'];
const STATES: readonly MeetingStatus[] = ['in_call', 'upcoming', 'ready', 'past'];
const OUTCOMES: readonly CalendarOutcome[] = ['deleted', 'not_found', 'failed', 'none'];

export function toMeeting(raw: Raw): Meeting {
  const slug = text(raw['slug']);
  const canDelete = raw['can_delete'];
  return {
    id: text(raw['id']),
    slug,
    organizer: text(raw['organizer']),
    title: text(raw['title']),
    visibility: raw['visibility'] === 'private' ? 'private' : 'public',
    kind: oneOf(raw['kind'], KINDS) ?? 'now',
    state: oneOf(raw['state'], STATES),
    createdAt: text(raw['created_at']),
    expiresAt: text(raw['expires_at']),
    noExpiry: raw['no_expiry'] === true,
    endedAt: text(raw['ended_at']),
    live: raw['live'] === true,
    inCall: raw['in_call'] === true,
    peopleInCall: count(raw['people_in_call']),
    startsAt: text(raw['starts_at']),
    endsAt: text(raw['ends_at']),
    lastUsedAt: text(raw['last_used_at']),
    calendarEvent: raw['calendar_event'] === true,
    canDelete: typeof canDelete === 'boolean' ? canDelete : null,
    joinPath: text(raw['join_path']) || (slug ? `/meet/${encodeURIComponent(slug)}` : ''),
    e2e: raw['e2e'] === true || raw['e2e'] === 'required-app-update' || looksSealed(raw['title']),
    sealedTitle: looksSealed(raw['title']) ? raw['title'] : '',
    locked: false,
    titlePending: raw['title_pending'] === true,
  };
}

export function toDetail(raw: Raw): MeetingDetail {
  const tags = raw['tag_ids'];
  return {
    ...toMeeting(raw),
    participants: list(raw['participants']).filter((name): name is string => typeof name === 'string' && name !== ''),
    tagIds: Array.isArray(tags) ? list(tags).map(Number).filter((id) => Number.isInteger(id) && id > 0) : null,
    conversationId: text(raw['conversation_id']),
  };
}

const http = () => getEngine().http;
const one = (id: string, rest = '') => `/api/meet/${encodeURIComponent(id)}${rest}`;

/** Meetings this person may open, newest first. */
export async function listMeetings(signal?: AbortSignal): Promise<Meeting[]> {
  const reply = await http().get<unknown>('/api/meet', signal ? { signal } : {});
  return openTitles(isRaw(reply) ? list(reply['meets']).filter(isRaw).map(toMeeting) : []);
}

export async function getMeeting(id: string, signal?: AbortSignal): Promise<MeetingDetail> {
  const reply = await http().get<unknown>(one(id), signal ? { signal } : {});
  return openTitle(toDetail(isRaw(reply) ? reply : {}));
}

/** The meeting a /meet/<name> link names; 403 when there is none this person may see. */
export async function getMeetingBySlug(slug: string, signal?: AbortSignal): Promise<MeetingDetail> {
  const reply = await http().get<unknown>(`/api/meet/by-slug/${encodeURIComponent(slug)}`, signal ? { signal } : {});
  return openTitle(toDetail(isRaw(reply) ? reply : {}));
}

function body(draft: Partial<MeetingDraft>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (draft.title !== undefined) out['title'] = draft.title;
  if (draft.visibility !== undefined) out['visibility'] = draft.visibility;
  if (draft.participants !== undefined) out['participants'] = draft.participants;
  if (draft.slug !== undefined) out['slug'] = draft.slug;
  if (draft.tagIds !== undefined) out['tag_ids'] = draft.tagIds;
  return out;
}

/** How a new meeting is made: `e2e` sends no title (the device seals it next, data/save.ts). */
export interface MakeOptions {
  readonly e2e?: boolean;
}

/** A new meeting, and (when made end-to-end) whether its space can be end-to-end now. */
export type MadeMeeting = Meeting & { readonly e2eReady: boolean };

function made(reply: unknown): MadeMeeting {
  const raw = isRaw(reply) ? reply : {};
  return { ...toMeeting(raw), e2eReady: raw['e2e_ready'] === true };
}

function newBody(draft: MeetingDraft, options: MakeOptions): Record<string, unknown> {
  const out = body(draft);
  if (!options.e2e) return out;
  delete out['title'];
  return { ...out, e2e: true };
}

/** A Meet now meeting (its participants come with the next GET). */
export async function createMeeting(draft: MeetingDraft, options: MakeOptions = {}): Promise<MadeMeeting> {
  const reply = await http().post<unknown>('/api/meet', newBody(draft, options));
  return made(reply);
}

/** The contract's UTC instants. */
const instant = (ms: number): string => new Date(ms).toISOString();

/**
 * A scheduled meeting: the server makes its event in the organiser's calendar
 * and invites the guests through it. 424 calendar_failed (see
 * isCalendarFailed) means the event couldn't be made, so nothing was kept.
 */
export async function scheduleMeeting(draft: MeetingDraft, schedule: Schedule, options: MakeOptions = {}): Promise<MadeMeeting> {
  const reply = await http().post<unknown>('/api/meet', {
    ...newBody(draft, options),
    schedule: {
      starts_at: instant(schedule.start),
      ends_at: instant(schedule.end),
      time_zone: schedule.timeZone,
      guests: schedule.guests,
      notify: schedule.notify,
    },
  });
  return made(reply);
}

/** The calendar event of a scheduled meeting couldn't be made (424 calendar_failed). */
export function isCalendarFailed(error: unknown): boolean {
  return isEngineError(error) && error.message === 'calendar_failed';
}

/** For a calendar event being edited: a scheduled meeting with no event tied to it yet (see syncMeeting). */
export async function createForCalendar(title: string, start: number, end: number): Promise<Meeting> {
  const reply = await http().post<unknown>('/api/meet', { title, visibility: 'public', starts_at: instant(start), ends_at: instant(end), for_calendar: true });
  return toMeeting(isRaw(reply) ? reply : {});
}

/** Line a meeting up with its calendar event (`uid` ties it to that event). Null: the event is gone, so the meeting was deleted. */
export async function syncMeeting(slug: string, uid?: string): Promise<Meeting | null> {
  const reply = await http().post<unknown>('/api/meet/sync', uid ? { slug, uid } : { slug });
  const meeting = isRaw(reply) ? reply['meeting'] : null;
  return isRaw(meeting) ? toMeeting(meeting) : null;
}

/** Organiser only. Sends only the fields given; `push` is the sealed invite for an end-to-end title. */
export async function updateMeeting(id: string, patch: Partial<MeetingDraft>, push?: SealedPush): Promise<MeetingDetail> {
  const reply = await http().patch<unknown>(one(id), push ? { ...body(patch), push } : body(patch));
  return openTitle(toDetail(isRaw(reply) ? reply : {}));
}

/** Organiser only: closes the running call for everyone. The link keeps working. */
export async function endCall(id: string): Promise<void> {
  await http().del(one(id));
}

/**
 * Organiser only: the meeting and its chat are gone for good, and so is its
 * calendar event (`notify` sends the guests a cancellation). The meeting is
 * deleted even when the calendar step fails.
 */
export async function deleteMeeting(id: string, notify = false): Promise<CalendarOutcome> {
  const reply = await http().del<unknown>(one(id, '/remove'), { query: { notify: notify ? 1 : 0 } });
  return (isRaw(reply) ? oneOf(reply['calendar'], OUTCOMES) : null) ?? 'none';
}

/** Off this person's list only; opening its link brings it back. */
export async function hideMeeting(id: string): Promise<void> {
  await http().post(one(id, '/hide'), {});
}

/** Deletes this person's own past meetings and hides other people's. */
export async function clearPast(): Promise<{ deleted: number; hidden: number }> {
  const reply = await http().post<unknown>('/api/meet/clear-past', {});
  const raw = isRaw(reply) ? reply : {};
  return { deleted: count(raw['deleted']), hidden: count(raw['hidden']) };
}

/**
 * `push`: the sealed "started the meeting" (end-to-end meetings), sent in case this join starts the call.
 * `e2ee`: this device can join an end-to-end call (the server refuses one without it, 409 e2ee_required).
 */
export async function meetingSession(id: string, push?: SealedPush, e2ee = false): Promise<JoinSession> {
  const reply = await http().post<unknown>(one(id, '/token'), { ...(push ? { push } : {}), ...(e2ee ? { e2ee: true } : {}) });
  const raw = isRaw(reply) ? reply : {};
  const session = { url: text(raw['url']), token: text(raw['token']), room: text(raw['room']), conversationId: text(raw['conversation_id']) };
  const call = isRaw(raw['e2ee']) ? raw['e2ee'] : null;
  return call ? { ...session, e2ee: { epoch: count(call['epoch']) } } : session;
}

/** People whose username or name contains `query` (the server wants two characters or more). */
export async function searchPeople(query: string, signal?: AbortSignal): Promise<PersonMatch[]> {
  const reply = await http().get<unknown>('/api/users/search', { query: { q: query }, ...(signal ? { signal } : {}) });
  const users = isRaw(reply) ? list(reply['users']).filter(isRaw) : [];
  return users
    .map((user) => ({ username: text(user['username']), name: text(user['display_name']) }))
    .filter((user) => user.username !== '');
}

/** One of the organiser's own meetings whose title is still plain (GET /api/meet/e2ee/plain). */
export interface PlainTitle {
  readonly id: string;
  readonly title: string;
}

export async function plainTitles(after: string): Promise<{ items: PlainTitle[]; next: string | null }> {
  const reply = await http().get<unknown>('/api/meet/e2ee/plain', { query: { after } });
  const raw = isRaw(reply) ? reply : {};
  const items = list(raw['items'])
    .filter(isRaw)
    .map((item) => ({ id: text(item['id']), title: text(item['title']) }))
    .filter((item) => item.id !== '' && item.title !== '');
  const next = text(raw['next']);
  return { items, next: next || null };
}

/** Sealed titles in place of the plain `base` each was read as (POST /api/meet/e2ee/seal). */
export async function sealTitles(items: readonly { id: string; title: string; base: string }[]): Promise<{ sealed: string[]; stale: string[] }> {
  const reply = await http().post<unknown>('/api/meet/e2ee/seal', { items });
  const raw = isRaw(reply) ? reply : {};
  const ids = (value: unknown) => list(value).filter((id): id is string => typeof id === 'string');
  return { sealed: ids(raw['sealed']), stale: ids(raw['stale']) };
}
