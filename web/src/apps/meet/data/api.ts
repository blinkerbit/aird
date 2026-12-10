// Meet's server API (aird/plugins/meet/handlers.py): meetings, the session
// that joins one, and the people and tags the edit dialog offers. Answers are
// read defensively, so a missing field never breaks a screen.
import { getEngine, isEngineError } from '@engine';

export type Visibility = 'public' | 'private';

/** A meeting as GET /api/meet lists it. */
export interface Meeting {
  readonly id: string;
  readonly slug: string;
  readonly organizer: string;
  readonly title: string;
  readonly visibility: Visibility;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly endedAt: string;
  /** The server's view when it answered: not ended and not expired. */
  readonly live: boolean;
  readonly joinPath: string;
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

/** POST /api/meet/{id}/token: what the call engine needs to join the room. */
export interface JoinSession {
  readonly url: string;
  readonly token: string;
  readonly room: string;
  readonly conversationId: string;
}

export interface PersonMatch {
  readonly username: string;
  readonly name: string;
}

export interface UserTag {
  readonly id: number;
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

export function toMeeting(raw: Raw): Meeting {
  const slug = text(raw['slug']);
  return {
    id: text(raw['id']),
    slug,
    organizer: text(raw['organizer']),
    title: text(raw['title']),
    visibility: raw['visibility'] === 'private' ? 'private' : 'public',
    createdAt: text(raw['created_at']),
    expiresAt: text(raw['expires_at']),
    endedAt: text(raw['ended_at']),
    live: raw['live'] === true,
    joinPath: text(raw['join_path']) || (slug ? `/meet/${encodeURIComponent(slug)}` : ''),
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
  return isRaw(reply) ? list(reply['meets']).filter(isRaw).map(toMeeting) : [];
}

export async function getMeeting(id: string, signal?: AbortSignal): Promise<MeetingDetail> {
  const reply = await http().get<unknown>(one(id), signal ? { signal } : {});
  return toDetail(isRaw(reply) ? reply : {});
}

/** The meeting a /meet/<name> link names; 403 when there is none this person may see. */
export async function getMeetingBySlug(slug: string, signal?: AbortSignal): Promise<MeetingDetail> {
  const reply = await http().get<unknown>(`/api/meet/by-slug/${encodeURIComponent(slug)}`, signal ? { signal } : {});
  return toDetail(isRaw(reply) ? reply : {});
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

/** The new meeting (its participants come with the next GET). */
export async function createMeeting(draft: MeetingDraft): Promise<Meeting> {
  const reply = await http().post<unknown>('/api/meet', body(draft));
  return toMeeting(isRaw(reply) ? reply : {});
}

/** Organiser only. Sends only the fields given. */
export async function updateMeeting(id: string, patch: Partial<MeetingDraft>): Promise<MeetingDetail> {
  const reply = await http().patch<unknown>(one(id), body(patch));
  return toDetail(isRaw(reply) ? reply : {});
}

/** Organiser only: it shows as ended to everyone. */
export async function endMeeting(id: string): Promise<void> {
  await http().del(one(id));
}

/** Organiser only: the meeting and its chat are gone for good. */
export async function deleteMeeting(id: string): Promise<void> {
  await http().del(one(id, '/remove'));
}

export async function meetingSession(id: string): Promise<JoinSession> {
  const reply = await http().post<unknown>(one(id, '/token'), {});
  const raw = isRaw(reply) ? reply : {};
  return { url: text(raw['url']), token: text(raw['token']), room: text(raw['room']), conversationId: text(raw['conversation_id']) };
}

/** People whose username or name contains `query` (the server wants two characters or more). */
export async function searchPeople(query: string, signal?: AbortSignal): Promise<PersonMatch[]> {
  const reply = await http().get<unknown>('/api/users/search', { query: { q: query }, ...(signal ? { signal } : {}) });
  const users = isRaw(reply) ? list(reply['users']).filter(isRaw) : [];
  return users
    .map((user) => ({ username: text(user['username']), name: text(user['display_name']) }))
    .filter((user) => user.username !== '');
}

function toTag(raw: Raw): UserTag {
  return { id: Number(raw['id']), name: text(raw['name']) };
}

/** This person's own tags (GET /api/user-tags). */
export async function myTags(signal?: AbortSignal): Promise<UserTag[]> {
  const reply = await http().get<unknown>('/api/user-tags', signal ? { signal } : {});
  const tags = isRaw(reply) ? list(reply['tags']).filter(isRaw) : [];
  return tags.map(toTag).filter((tag) => Number.isInteger(tag.id) && tag.id > 0 && tag.name !== '');
}

/** A tag that could not be made (the name is too long, or the server refused). */
export class TagError extends Error {
  constructor(readonly tag: string) {
    super(`Could not create the tag ${tag}`);
    this.name = 'TagError';
  }
}

const validTag = (tag: UserTag | null): tag is UserTag => tag !== null && Number.isInteger(tag.id) && tag.id > 0;

/** A new private tag; when one by that name already exists, that one. */
export async function ensureTag(name: string): Promise<UserTag> {
  let created: UserTag | null = null;
  try {
    const reply = await http().post<unknown>('/api/user-tags', { name, access: 'none' });
    created = isRaw(reply) ? toTag(reply) : null;
  } catch (error) {
    if (isEngineError(error, 'bad_request')) throw new TagError(name);
    // 409: it exists already; look it up below.
    if (!isEngineError(error, 'conflict')) throw error;
  }
  if (validTag(created)) return created;
  const wanted = name.toLowerCase();
  const found = (await myTags()).find((tag) => tag.name.toLowerCase() === wanted) ?? null;
  if (!validTag(found)) throw new TagError(name);
  return found;
}
