// The Notifications API (docs/blinks-notifications-api.md, "Notifications"):
// one page of items, the unread count, read state and muted groups. Answers
// are read defensively, so a missing or odd field never breaks the list.
import { getEngine } from '@engine';

const BASE = '/api/next/notifications';
export const PAGE_SIZE = 50;

/** The list's filters; `meetings` covers meetings and calls, `calendar` calendar and bookings. */
export const FILTERS = ['all', 'mentions', 'lists', 'meetings', 'calendar'] as const;
export type NotificationFilter = (typeof FILTERS)[number];

export interface Actor {
  readonly username: string;
  readonly name: string;
}

/**
 * The detailed text of an end-to-end item, sealed with its place's push key
 * (docs/e2ee-format.md §8): title and body are then the general fallback, and
 * the device opens this (data/sealed.ts).
 */
export interface SealedText {
  readonly v: 1;
  readonly space: string;
  readonly e: number;
  readonly iv: string;
  readonly ct: string;
}

export interface NotificationItem {
  readonly id: string;
  /** 'list.changes', 'mention', …; an unknown kind shows with a bell. */
  readonly kind: string;
  /** Updates to one thing share a group ('list:abc123'); muting works on it. */
  readonly group: string;
  /** Newest first, up to 5. */
  readonly actors: readonly Actor[];
  /** Everyone in the group, which can be more than `actors`. */
  readonly actorCount: number;
  /** Updates merged into this item. */
  readonly count: number;
  readonly title: string;
  readonly body: string;
  /** A path on this site. */
  readonly url: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly readAt: number | null;
  /** Present only for end-to-end items (the e2ee flag on). */
  readonly e2e?: SealedText;
}

export interface NotificationPage {
  readonly items: readonly NotificationItem[];
  readonly unread: number;
  /** The cursor for older items, or null at the end. */
  readonly next: string | null;
}

/** What POST read marks: some items, one group, or everything. */
export type ReadTarget = { readonly ids: readonly string[] } | { readonly group: string } | { readonly all: true };

type Raw = Readonly<Record<string, unknown>>;

function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function whole(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

/** Only paths on this site open: anything else (another site, a script) goes to the list. */
export function safePath(url: string): string {
  return url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\') ? url : '/notifications';
}

function toActor(raw: unknown): Actor | null {
  if (!isRaw(raw)) return null;
  const username = text(raw['username']);
  const name = text(raw['name']).trim() || username;
  return username || name ? { username, name } : null;
}

const SPACE_ID = /^[a-z][a-z0-9]{0,15}:\S{1,400}$/;
const B64U = /^[A-Za-z0-9_-]+$/;

/** A sealed push as the server checked it, or undefined for anything else. */
export function toSealed(raw: unknown): SealedText | undefined {
  if (!isRaw(raw) || raw['v'] !== 1) return undefined;
  const space = text(raw['space']);
  const e = raw['e'];
  const iv = text(raw['iv']);
  const ct = text(raw['ct']);
  if (!SPACE_ID.test(space) || typeof e !== 'number' || !Number.isSafeInteger(e) || e < 1) return undefined;
  if (!B64U.test(iv) || !B64U.test(ct)) return undefined;
  return { v: 1, space, e, iv, ct };
}

export function toItem(raw: unknown): NotificationItem | null {
  if (!isRaw(raw)) return null;
  const id = text(raw['id']);
  if (!id) return null;
  const actors = (Array.isArray(raw['actors']) ? raw['actors'] : []).map(toActor).filter((actor): actor is Actor => actor !== null);
  const createdAt = whole(raw['createdAt'], 0);
  const readAt = raw['readAt'];
  return {
    id,
    kind: text(raw['kind']),
    group: text(raw['group']),
    actors,
    actorCount: Math.max(whole(raw['actorCount'], actors.length), actors.length),
    count: Math.max(1, whole(raw['count'], 1)),
    title: text(raw['title']),
    body: text(raw['body']),
    url: safePath(text(raw['url'])),
    createdAt,
    updatedAt: whole(raw['updatedAt'], createdAt),
    readAt: typeof readAt === 'number' && Number.isFinite(readAt) ? readAt : null,
    ...withSealed(raw['e2e']),
  };
}

function withSealed(raw: unknown): { e2e?: SealedText } {
  const e2e = toSealed(raw);
  return e2e ? { e2e } : {};
}

function unreadOf(reply: unknown): number {
  return isRaw(reply) ? whole(reply['unread'], 0) : 0;
}

function groupsOf(reply: unknown): string[] {
  const groups = isRaw(reply) && Array.isArray(reply['groups']) ? reply['groups'] : [];
  return groups.filter((group): group is string => typeof group === 'string' && group !== '');
}

export async function fetchPage(filter: NotificationFilter, before: string | null = null, limit = PAGE_SIZE): Promise<NotificationPage> {
  const reply = await getEngine().http.get<unknown>(BASE, { query: { filter, limit, ...(before ? { before } : {}) } });
  const items = isRaw(reply) && Array.isArray(reply['items']) ? reply['items'] : [];
  const next = isRaw(reply) ? text(reply['next']) : '';
  return {
    items: items.map(toItem).filter((item): item is NotificationItem => item !== null),
    unread: unreadOf(reply),
    next: next || null,
  };
}

export async function fetchUnread(): Promise<number> {
  return unreadOf(await getEngine().http.get<unknown>(`${BASE}/unread`));
}

/** Marks items read; answers the new unread count. */
export async function markRead(target: ReadTarget): Promise<number> {
  return unreadOf(await getEngine().http.post<unknown>(`${BASE}/read`, target));
}

export async function fetchMuted(): Promise<string[]> {
  return groupsOf(await getEngine().http.get<unknown>(`${BASE}/muted`));
}

/** Turns pushes for a group off (muted) or on again; answers every muted group. */
export async function setMuted(group: string, muted: boolean): Promise<string[]> {
  return groupsOf(await getEngine().http.post<unknown>(`${BASE}/mute`, { group, muted }));
}
