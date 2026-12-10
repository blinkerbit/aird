// The message list as rows on screen: section and date-group headers, the
// listed messages (or conversations), and conversations opened in place. Pure
// functions, so grouping and folding are tested without a screen.
import { addDays, compareDates, startOfWeek, todayIn, weekStartFor, zonedParts, formatLocale, localTimeZone } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { isCategory, type Section } from '../data/list';

export type DateGroup = 'today' | 'yesterday' | 'weekday' | 'lastWeek' | 'lastMonth' | 'older';

export type ListItem =
  | {
      readonly kind: 'header';
      readonly key: string;
      readonly label: string;
      readonly count: number | null;
      readonly folded: boolean;
      readonly level: 'section' | 'group';
      /** The section a section heading starts. */
      readonly section?: Section;
    }
  | { readonly kind: 'row'; readonly key: string; readonly account: string; readonly id: string; readonly slot: number; readonly index: number; readonly expandable: boolean; readonly expanded: boolean }
  | { readonly kind: 'member'; readonly key: string; readonly account: string; readonly id: string; readonly parent: string; readonly last: boolean }
  | { readonly kind: 'hole'; readonly key: string; readonly slot: number; readonly position: number };

export interface Slot {
  /** The section this slot fills: null for a plain list. */
  readonly section: Section | null;
  readonly account: string;
  readonly ids: readonly (string | undefined)[];
  readonly total: number | null;
}

export interface RowFacts {
  /** receivedAt in ms, when the row's record is known. */
  readonly at: number | null;
  /** Messages in the conversation (1 when conversations are off). */
  readonly count: number;
  /** Member ids, oldest first (for opening the conversation in place). */
  readonly members: readonly string[];
}

export interface BuildOptions {
  readonly groupByDate: boolean;
  readonly folded: ReadonlySet<string>;
  readonly expanded: ReadonlySet<string>;
  /** Facts about a listed message ("account\nid"). */
  readonly facts: (account: string, id: string) => RowFacts | null;
  /** Labels (already translated). */
  readonly label: (key: string, date?: PlainDate) => string;
  readonly now?: number;
  readonly timeZone?: string;
  readonly weekStart?: number;
  /** Merge slots by date (views across accounts), section by section. */
  readonly merge: boolean;
}

export const rowKeyOf = (account: string, id: string) => `${account}\n${id}`;

/** Which date group a moment falls in, seen from today. */
export function dateGroup(at: number, today: PlainDate, timeZone: string, weekStart: number): { group: DateGroup; date: PlainDate } {
  const date = zonedParts(at, timeZone).date;
  if (compareDates(date, today) >= 0) return { group: 'today', date };
  if (compareDates(date, addDays(today, -1)) >= 0) return { group: 'yesterday', date };
  const week = startOfWeek(today, weekStart);
  if (compareDates(date, week) >= 0) return { group: 'weekday', date };
  if (compareDates(date, addDays(week, -7)) >= 0) return { group: 'lastWeek', date };
  const monthStart: PlainDate = { year: today.year, month: today.month, day: 1 };
  const lastMonth: PlainDate = today.month === 1 ? { year: today.year - 1, month: 12, day: 1 } : { year: today.year, month: today.month - 1, day: 1 };
  if (compareDates(date, monthStart) >= 0 || compareDates(date, lastMonth) >= 0) return { group: 'lastMonth', date };
  return { group: 'older', date };
}

function groupKey(group: DateGroup, date: PlainDate): string {
  return group === 'weekday' ? `group:weekday:${date.year}-${date.month}-${date.day}` : `group:${group}`;
}

interface Builder {
  readonly items: ListItem[];
  readonly options: BuildOptions;
  today: PlainDate;
  zone: string;
  weekStart: number;
}

function pushRows(builder: Builder, rows: readonly { account: string; id: string; slot: number }[], sectionKey: string | null): void {
  const { items, options } = builder;
  let current: string | null = null;
  let foldedGroup = false;
  rows.forEach((row, offset) => {
    const key = rowKeyOf(row.account, row.id);
    const facts = options.facts(row.account, row.id);
    if (options.groupByDate && facts?.at != null) {
      const { group, date } = dateGroup(facts.at, builder.today, builder.zone, builder.weekStart);
      const gkey = `${sectionKey ?? ''}${groupKey(group, date)}`;
      if (gkey !== current) {
        current = gkey;
        foldedGroup = options.folded.has(gkey);
        items.push({ kind: 'header', key: gkey, label: options.label(group, date), count: null, folded: foldedGroup, level: 'group' });
      }
    }
    if (foldedGroup) return;
    const count = facts?.count ?? 1;
    const expanded = count > 1 && options.expanded.has(key);
    items.push({ kind: 'row', key, account: row.account, id: row.id, slot: row.slot, index: offset, expandable: count > 1, expanded });
    if (expanded && facts) {
      facts.members.forEach((member, at) => {
        items.push({ kind: 'member', key: `${key}\n${member}`, account: row.account, id: member, parent: key, last: at === facts.members.length - 1 });
      });
    }
  });
}

type Placed = { account: string; id: string; slot: number };

/** Loaded rows of a slot in order, up to its first gap, and how many follow unloaded. */
function loadedPrefix(slot: Slot, index: number): { rows: Placed[]; holes: number } {
  const rows: Placed[] = [];
  let at = 0;
  for (; at < slot.ids.length; at += 1) {
    const id = slot.ids[at];
    if (!id) break;
    rows.push({ account: slot.account, id, slot: index });
  }
  const known = slot.total ?? slot.ids.length;
  return { rows, holes: Math.max(0, known - at) };
}

function pushHoles(items: ListItem[], slot: number, from: number, count: number, sectionKey: string | null): void {
  for (let at = 0; at < count; at += 1) items.push({ kind: 'hole', key: `hole:${sectionKey ?? ''}${slot}:${from + at}`, slot, position: from + at });
}

/** Rows of several accounts merged newest first (only what is loaded can be placed). */
function mergedRows(slots: readonly { readonly slot: Slot; readonly index: number }[], options: BuildOptions): { rows: Placed[]; holes: number } {
  const parts = slots.map(({ slot, index }) => loadedPrefix(slot, index));
  const rows = parts.flatMap((part) => part.rows);
  const at = (row: Placed) => options.facts(row.account, row.id)?.at ?? 0;
  rows.sort((a, b) => at(b) - at(a));
  return { rows, holes: parts.reduce((sum, part) => sum + part.holes, 0) };
}

interface Group {
  readonly section: Section | null;
  readonly slots: { readonly slot: Slot; readonly index: number }[];
}

/** Slots side by side in sections (one slot per account in each), in the order they came. */
function groupSlots(slots: readonly Slot[]): Group[] {
  const groups: Group[] = [];
  slots.forEach((slot, index) => {
    const group = groups.find((item) => item.section === slot.section);
    if (group) group.slots.push({ slot, index });
    else groups.push({ section: slot.section, slots: [{ slot, index }] });
  });
  return groups;
}

const sizeOf = (slot: Slot) => slot.total ?? slot.ids.length;

/**
 * A section's heading: its key (rows and groups under it are keyed by it too),
 * and whether its rows show (not folded; an empty section above the rest gets
 * no heading and takes no room).
 */
function sectionHeading(builder: Builder, group: Group, restLabel: string): { key: string | null; show: boolean } {
  if (!group.section) return { key: null, show: true };
  const key = `section:${group.section}:`;
  const count = group.slots.reduce((sum, { slot }) => sum + sizeOf(slot), 0);
  if (group.section !== 'rest' && count === 0) return { key, show: false };
  const folded = builder.options.folded.has(key);
  const label = builder.options.label(group.section === 'rest' ? restLabel : group.section);
  builder.items.push({ kind: 'header', key, label, count, folded, level: 'section', section: group.section });
  return { key, show: !folded };
}

/** A group's rows, then holes for the rows not loaded yet. */
function pushGroupRows(builder: Builder, group: Group, sectionKey: string | null): void {
  if (builder.options.merge) {
    // Rows of every account interleave, so the position within a slot means nothing: -1.
    const { rows, holes } = mergedRows(group.slots, builder.options);
    pushRows(builder, rows.map((row) => ({ ...row, slot: -1 })), sectionKey);
    pushHoles(builder.items, -1, rows.length, holes, sectionKey);
    return;
  }
  for (const { slot, index } of group.slots) {
    const { rows, holes } = loadedPrefix(slot, index);
    pushRows(builder, rows, sectionKey);
    pushHoles(builder.items, index, rows.length, holes, sectionKey);
  }
}

export function buildItems(slots: readonly Slot[], options: BuildOptions): ListItem[] {
  const zone = options.timeZone ?? localTimeZone();
  const builder: Builder = {
    items: [],
    options,
    zone,
    today: todayIn(zone, options.now ?? Date.now()),
    weekStart: options.weekStart ?? weekStartFor(formatLocale()),
  };
  // Section headers only when a section above the rest has mail: on its own,
  // "Everything else" is just the list.
  const sectioned = slots.some((slot) => slot.section && slot.section !== 'rest' && sizeOf(slot) > 0);
  // With the Inbox's kinds of mail, the rest are Updates.
  const restLabel = slots.some((slot) => isCategory(slot.section)) ? 'updates' : 'rest';
  for (const group of groupSlots(slots)) {
    const heading = sectioned ? sectionHeading(builder, group, restLabel) : { key: null, show: true };
    if (heading.show) pushGroupRows(builder, group, heading.key);
  }
  return builder.items;
}

/**
 * Where items first..last sit among the listed rows (loaded or not), counted
 * from 1: "1–50" of "1–50 of 1,234". Null when no row is in that stretch.
 */
export function rowSpan(items: readonly ListItem[], first: number, last: number): { from: number; to: number } | null {
  let before = 0;
  let inside = 0;
  items.forEach((item, at) => {
    if (item.kind !== 'row' && item.kind !== 'hole') return;
    if (at < first) before += 1;
    else if (at <= last) inside += 1;
  });
  return inside ? { from: before + 1, to: before + inside } : null;
}

// ── One-time codes ─────────────────────────────────────────────────────────

const CODE_WORDS = /\b(?:code|otp|passcode|password|pin|verification|verify|one[- ]time|login|sign[- ]in|2fa|security)\b|कोड|குறியீடு|కోడ్|ಕೋಡ್/i;
const CODE_DAY_MS = 24 * 3600 * 1000;

/** A verification code in a subject or preview ("Your code is 482913"), or null. */
export function findCode(subject: string, preview: string, receivedAt: number | null, now = Date.now()): string | null {
  if (receivedAt !== null && now - receivedAt > CODE_DAY_MS) return null;
  const text = `${subject}\n${preview}`;
  if (!CODE_WORDS.test(text)) return null;
  const candidates: string[] = [];
  for (const match of text.matchAll(/(?<![\w.,/-])(\d{3}[ -]\d{3}|\d{4,8})(?![\w.,/-])/g)) {
    const value = (match[1] ?? '').replace(/[ -]/g, '');
    // A bare year is not a code.
    if (value.length === 4 && /^(?:19|20)\d\d$/.test(value)) continue;
    candidates.push(value);
  }
  // The one nearest six digits long wins; of equals, the first (the sort is stable).
  candidates.sort((a, b) => Math.abs(a.length - 6) - Math.abs(b.length - 6));
  return candidates[0] ?? null;
}
