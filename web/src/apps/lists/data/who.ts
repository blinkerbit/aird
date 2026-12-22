// The pure side of "who changed what": each person's colour, short names,
// times, a row's history line, the Activity panel's groups and where ghost
// rows of removed items go. The screens in ui/who/ draw these.
import { daysBetween, formatInstant, localTimeZone, relativeDay, todayIn, zonedParts } from '@lib/time';
import { t } from '@shell';
import type { Activity, ActivityEntry, Person, Removed } from './activity';
import type { Row } from './model';

/** Person colours, --lists-person-0 … -7 in lists.css. */
export const PERSON_COLOURS = 8;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A stable colour (0…7) for a username: FNV-1a of it in lower case, so every device and session agrees. */
export function personColour(username: string): number {
  let hash = 0x811c9dc5;
  const seed = username.toLowerCase();
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % PERSON_COLOURS;
}

/** The class that sets --lists-person for a username (rows, avatars, names). */
export function personClass(username: string): string {
  return `lists-person-${personColour(username)}`;
}

/** Everyone named, by username (ignoring case). */
export type People = ReadonlyMap<string, Person>;

export function peopleOf(list: readonly Person[]): People {
  return new Map(list.map((person) => [person.username.toLowerCase(), person]));
}

export function personOf(people: People, username: string): Person {
  return people.get(username.toLowerCase()) ?? { username, name: username };
}

/** "Asha" for "Asha Rao": the short name rows and the panel show. */
export function firstName(person: Person): string {
  const name = person.name.trim() || person.username;
  return name.split(/\s+/u)[0] ?? name;
}

export function isMe(username: string, me: string): boolean {
  return same(username, me);
}

/** "09:10" today, "yesterday 09:10", "Fri 12 Dec 09:10" before. */
export function whenShort(at: number, now = Date.now(), zone = localTimeZone()): string {
  const clock = formatInstant(at, { hour: 'numeric', minute: '2-digit' }, zone);
  const { date } = zonedParts(at, zone);
  const today = todayIn(zone, now);
  const days = daysBetween(today, date);
  if (days === 0) return clock;
  if (Math.abs(days) <= 1) return `${relativeDay(date, today)} ${clock}`;
  const day = formatInstant(at, { weekday: 'short', day: 'numeric', month: 'short', ...(Math.abs(days) > 300 ? { year: 'numeric' } : {}) }, zone);
  return `${day} ${clock}`;
}

/** "today 18:40", "yesterday 18:40", "Fri 12 Dec 18:40": when you last looked. */
export function whenSince(at: number, now = Date.now(), zone = localTimeZone()): string {
  const { date } = zonedParts(at, zone);
  const today = todayIn(zone, now);
  return daysBetween(today, date) === 0 ? `${relativeDay(date, today)} ${whenShort(at, now, zone)}` : whenShort(at, now, zone);
}

/** "6 changes since yesterday 18:40" (or since you were added, when you never looked). */
export function sinceText(activity: Pick<Activity, 'changes' | 'seenAt'>, now = Date.now()): string {
  if (activity.seenAt === null) return t('lists.who.sinceAdded', { count: activity.changes });
  return t('lists.who.since', { count: activity.changes, when: whenSince(activity.seenAt, now) });
}

const ACTIONS = new Set(['add', 'edit', 'check', 'uncheck', 'delete', 'restore', 'move', 'note', 'due', 'members', 'labels', 'rename', 'status', 'priority', 'start', 'repeat', 'assign', 'blocked', 'repeat-done']);

/** What an entry did, before the item's text (the Activity panel): "checked", "changed notes on", "renamed the list to". */
export function actionVerb(action: string): string {
  return ACTIONS.has(action) ? t(`lists.who.action.${action}`) : t('lists.who.action.other');
}

/** What an entry did, on its own (a row's history): "checked", "changed notes", "renamed the list". */
export function historyVerb(action: string): string {
  return ACTIONS.has(action) ? t(`lists.who.did.${action}`) : t('lists.who.did.other');
}

/** A row's history, oldest first: "Ravi added · 09:10 → Asha checked · 10:42" (the last few steps). */
export function historyLine(entries: readonly ActivityEntry[], people: People, now = Date.now(), most = 6): string {
  const steps = [...entries].reverse().slice(-most);
  return steps.map((entry) => `${firstName(personOf(people, entry.by))} ${historyVerb(entry.action)} · ${whenShort(entry.at, now)}`).join(' → ');
}

/** Entries by item id, newest first as they came. */
export function entriesByItem(entries: readonly ActivityEntry[]): ReadonlyMap<string, readonly ActivityEntry[]> {
  const out = new Map<string, ActivityEntry[]>();
  for (const entry of entries) {
    if (!entry.itemId) continue;
    const list = out.get(entry.itemId);
    if (list) list.push(entry);
    else out.set(entry.itemId, [entry]);
  }
  return out;
}

// --------------------------------------------------------------------------- the Activity panel

/** One person's changes within a few minutes: "Asha · 10:40 — checked Milk, Eggs; added Bread". */
export interface ActivityGroup {
  readonly key: string;
  readonly by: string;
  /** The newest entry's time. */
  readonly at: number;
  /** Verb and the item texts, in the order they first came (newest first). */
  readonly parts: readonly { readonly verb: string; readonly texts: readonly string[] }[];
  /** Items to scroll to, newest first. */
  readonly itemIds: readonly string[];
}

export const GROUP_MS = 10 * 60 * 1000;

function entryText(entry: ActivityEntry): string {
  if (entry.action === 'rename') return entry.after || entry.text;
  return entry.text.trim() || t('lists.item.empty');
}

/** Entries (newest first) grouped by person: a group holds one person's run of entries within GROUP_MS of its newest. */
export function groupEntries(entries: readonly ActivityEntry[]): ActivityGroup[] {
  const groups: { key: string; by: string; at: number; entries: ActivityEntry[] }[] = [];
  for (const entry of entries) {
    const last = groups[groups.length - 1];
    if (last && same(last.by, entry.by) && last.at - entry.at <= GROUP_MS) last.entries.push(entry);
    else groups.push({ key: entry.id, by: entry.by, at: entry.at, entries: [entry] });
  }
  return groups.map((group) => {
    const parts: { verb: string; texts: string[] }[] = [];
    for (const entry of group.entries) {
      const verb = actionVerb(entry.action);
      const part = parts.find((candidate) => candidate.verb === verb);
      const shown = entryText(entry);
      if (!part) parts.push({ verb, texts: [shown] });
      else if (!part.texts.includes(shown)) part.texts.push(shown);
    }
    const itemIds = [...new Set(group.entries.flatMap((entry) => (entry.itemId ? [entry.itemId] : [])))];
    return { key: group.key, by: group.by, at: group.at, parts, itemIds };
  });
}

/** "checked Milk, Eggs; added Bread". */
export function groupText(group: ActivityGroup): string {
  return group.parts.map((part) => `${part.verb} ${part.texts.join(', ')}`).join('; ');
}

// --------------------------------------------------------------------------- rows on screen

/** Removed items of one person, shown as one folded row where the first of them was. */
export interface Ghost {
  readonly key: string;
  readonly by: string;
  readonly order: string;
  readonly items: readonly Removed[];
}

function byText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** One ghost per person, in list order; items inside in list order too. */
export function ghostsOf(removed: readonly Removed[]): Ghost[] {
  const byPerson = new Map<string, Removed[]>();
  for (const entry of removed) {
    const key = entry.by.toLowerCase();
    const list = byPerson.get(key);
    if (list) list.push(entry);
    else byPerson.set(key, [entry]);
  }
  return [...byPerson.entries()]
    .map(([key, items]) => {
      const sorted = [...items].sort((a, b) => byText(a.item.order, b.item.order));
      return { key, by: sorted[0]?.by ?? key, order: sorted[0]?.item.order ?? '', items: sorted };
    })
    .sort((a, b) => byText(a.order, b.order));
}

/** What the outline draws, top to bottom: lines, ghost rows of removed items, and "… n more" breaks. */
export type Slot =
  | { readonly kind: 'row'; readonly row: Row }
  | { readonly kind: 'ghost'; readonly ghost: Ghost }
  | { readonly kind: 'gap'; readonly key: string; readonly count: number };

/**
 * The rows with each ghost before the first row that sorts after it ("where
 * they were"). With `onlyChanges`, runs of unchanged rows fold into gaps,
 * except the runs whose key (their first row's id) is in `opened`.
 */
export function slotsOf(rows: readonly Row[], ghosts: readonly Ghost[], onlyChanges: boolean, changed: ReadonlySet<string>, opened: ReadonlySet<string> = new Set()): Slot[] {
  const placed: Slot[] = [];
  let next = 0;
  for (const row of rows) {
    while (next < ghosts.length && byText(ghosts[next]?.order ?? '', row.item.order) < 0) {
      const ghost = ghosts[next];
      if (ghost) placed.push({ kind: 'ghost', ghost });
      next += 1;
    }
    placed.push({ kind: 'row', row });
  }
  for (; next < ghosts.length; next += 1) {
    const ghost = ghosts[next];
    if (ghost) placed.push({ kind: 'ghost', ghost });
  }
  if (!onlyChanges) return placed;
  const out: Slot[] = [];
  let run: Row[] = [];
  const flush = () => {
    const first = run[0];
    if (!first) return;
    if (opened.has(first.item.id)) out.push(...run.map((row): Slot => ({ kind: 'row', row })));
    else out.push({ kind: 'gap', key: first.item.id, count: run.length });
    run = [];
  };
  for (const slot of placed) {
    if (slot.kind === 'row' && !changed.has(slot.row.item.id)) {
      run.push(slot.row);
      continue;
    }
    flush();
    out.push(slot);
  }
  flush();
  return out;
}

/** The depth a restored item can take after `above` (one deeper at most). */
export function restoreDepth(depth: number, above: { readonly depth: number } | undefined): number {
  return Math.max(0, Math.min(depth, above ? above.depth + 1 : 0));
}
