// Who changed what in a shared list (docs/blinks-notifications-api.md, "Lists:
// who changed what"): one list's activity, "I have looked at it now", and the
// unseen counts the rail and the nav badge show. Plain JSON calls through the
// engine's http (it adds the XSRF header to POSTs); nothing here is cached by
// the engine. Replies are read defensively: a field the server leaves out is
// an empty value, never a crash.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import type { ItemKind } from './model';
import { ITEM_KINDS } from './model';

const BASE = '/api/next/lists';

/** A row's net change since you last looked (other people's changes only). */
export type MarkChange = 'added' | 'edited' | 'checked' | 'unchecked' | 'notes' | 'due' | 'changed';
const MARK_CHANGES: readonly MarkChange[] = ['added', 'edited', 'checked', 'unchecked', 'notes', 'due', 'changed'];

export interface Mark {
  readonly itemId: string;
  readonly change: MarkChange;
  /** The last person who changed it. */
  readonly by: string;
  readonly at: number;
  /** For an edit: the text when you last looked. */
  readonly before?: string;
}

/** What is needed to put a removed item back with the usual create. */
export interface RemovedShape {
  readonly text: string;
  readonly kind: ItemKind;
  readonly done: boolean;
  readonly depth: number;
  readonly order: string;
  readonly notes: string;
  readonly labels: readonly string[];
}

export interface Removed {
  readonly itemId: string;
  readonly by: string;
  readonly at: number;
  readonly text: string;
  readonly item: RemovedShape;
}

export interface ActivityEntry {
  readonly id: string;
  readonly by: string;
  readonly at: number;
  /** add, edit, check, uncheck, delete, restore, move, note, due, members, labels or rename (more may come). */
  readonly action: string;
  /** Null for changes to the list itself (rename). */
  readonly itemId: string | null;
  /** The item's text at that moment (the list's title for rename). */
  readonly text: string;
  readonly before?: string;
  readonly after?: string;
}

export interface Person {
  readonly username: string;
  readonly name: string;
}

export interface Activity {
  readonly listId: string;
  /** When you last looked; null: never. */
  readonly seenAt: number | null;
  /** Marks plus removed items. */
  readonly changes: number;
  readonly marks: readonly Mark[];
  readonly removed: readonly Removed[];
  /** Newest first, your own changes included. */
  readonly entries: readonly ActivityEntry[];
  readonly people: readonly Person[];
}

export interface Unread {
  readonly total: number;
  /** List id to its count; lists with nothing new are left out. */
  readonly lists: ReadonlyMap<string, number>;
}

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);
const time = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const rows = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter(isRaw) : []);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);

function toMark(raw: Raw): Mark | null {
  const itemId = text(raw['itemId']);
  const change = raw['change'] as MarkChange;
  if (!itemId || !MARK_CHANGES.includes(change)) return null;
  const before = raw['before'];
  return { itemId, change, by: text(raw['by']), at: time(raw['at']), ...(typeof before === 'string' ? { before } : {}) };
}

function toShape(raw: unknown, fallback: string): RemovedShape {
  const item = isRaw(raw) ? raw : {};
  const kind = ITEM_KINDS.includes(item['kind'] as ItemKind) ? (item['kind'] as ItemKind) : 'checkbox';
  const depth = typeof item['depth'] === 'number' && Number.isFinite(item['depth']) ? Math.max(0, Math.trunc(item['depth'])) : 0;
  return {
    text: typeof item['text'] === 'string' ? item['text'] : fallback,
    kind,
    done: kind === 'checkbox' && item['done'] === true,
    depth,
    order: text(item['order']),
    notes: text(item['notes']),
    labels: strings(item['labels']),
  };
}

function toRemoved(raw: Raw): Removed | null {
  const itemId = text(raw['itemId']);
  if (!itemId) return null;
  const shown = text(raw['text']);
  return { itemId, by: text(raw['by']), at: time(raw['at']), text: shown, item: toShape(raw['item'], shown) };
}

function toEntry(raw: Raw): ActivityEntry | null {
  const id = text(raw['id']);
  const action = text(raw['action']);
  if (!id || !action) return null;
  const itemId = text(raw['itemId']);
  const before = raw['before'];
  const after = raw['after'];
  return {
    id,
    by: text(raw['by']),
    at: time(raw['at']),
    action,
    itemId: itemId || null,
    text: text(raw['text']),
    ...(typeof before === 'string' ? { before } : {}),
    ...(typeof after === 'string' ? { after } : {}),
  };
}

const present = <T>(value: T | null): value is T => value !== null;

/** A reply of GET /api/next/lists/activity as the screen uses it. */
export function toActivity(raw: unknown, listId: string): Activity {
  const body = isRaw(raw) ? raw : {};
  const marks = rows(body['marks']).map(toMark).filter(present);
  const removed = rows(body['removed']).map(toRemoved).filter(present);
  const seen = body['seenAt'];
  const changes = body['changes'];
  return {
    listId: text(body['listId']) || listId,
    seenAt: typeof seen === 'number' && Number.isFinite(seen) ? seen : null,
    changes: typeof changes === 'number' ? count(changes) : marks.length + removed.length,
    marks,
    removed,
    entries: rows(body['entries']).map(toEntry).filter(present),
    people: rows(body['people'])
      .map((person) => ({ username: text(person['username']), name: text(person['name']) }))
      .filter((person) => person.username),
  };
}

export function toUnread(raw: unknown): Unread {
  const body = isRaw(raw) ? raw : {};
  const lists = new Map<string, number>();
  for (const entry of rows(body['lists'])) {
    const id = text(entry['id']);
    const n = count(entry['count']);
    if (id && n > 0) lists.set(id, n);
  }
  const total = body['total'];
  return { total: typeof total === 'number' ? count(total) : [...lists.values()].reduce((sum, n) => sum + n, 0), lists };
}

// --------------------------------------------------------------------------- calls

/** One list's marks, removed items, history and the people named in them. */
export async function activity(listId: string, signal?: AbortSignal): Promise<Activity> {
  const reply = await getEngine().http.get<unknown>(`${BASE}/activity`, { query: { list: listId }, ...(signal ? { signal } : {}) });
  return toActivity(reply, listId);
}

/** You have looked at the list now. Also marks its notifications read; the reply has your new unseen total. */
export async function markSeen(listId: string): Promise<{ readonly seenAt: number | null; readonly total: number | null }> {
  const reply = await getEngine().http.post<unknown>(`${BASE}/seen`, { listId });
  const body = isRaw(reply) ? reply : {};
  const unread = isRaw(body['unread']) ? body['unread'] : {};
  const seenAt = body['seenAt'];
  const total = unread['total'];
  return { seenAt: typeof seenAt === 'number' ? seenAt : null, total: typeof total === 'number' ? count(total) : null };
}

/** Lists with changes you haven't seen, and their total. */
export async function unread(): Promise<Unread> {
  return toUnread(await getEngine().http.get<unknown>(`${BASE}/unread`));
}

// --------------------------------------------------------------------------- unseen counts

const NONE: Unread = { total: 0, lists: new Map() };

/** The rail's counts and the nav badge's total, shared by both. */
export const unreadCounts = signal<Unread>(NONE);

let asking: Promise<void> | null = null;
let askAgain = false;

/** Fetch the counts again (a call already on its way is followed by one more). Failures keep what is shown. */
export function refreshUnread(): Promise<void> {
  if (asking) {
    askAgain = true;
    return asking;
  }
  asking = unread()
    .then(
      (found) => {
        unreadCounts.value = found;
      },
      () => undefined,
    )
    .finally(() => {
      asking = null;
      if (askAgain) {
        askAgain = false;
        void refreshUnread();
      }
    });
  return asking;
}

/** A list was just seen: its count goes at once (the server's next count follows). */
export function seenHere(listId: string, total: number | null): void {
  const current = unreadCounts.peek();
  if (!current.lists.has(listId) && (total === null || total === current.total)) return;
  const lists = new Map(current.lists);
  const dropped = lists.get(listId) ?? 0;
  lists.delete(listId);
  unreadCounts.value = { total: total ?? Math.max(0, current.total - dropped), lists };
}

/** Tests: forget the counts. */
export function resetUnread(): void {
  unreadCounts.value = NONE;
  asking = null;
  askAgain = false;
}
