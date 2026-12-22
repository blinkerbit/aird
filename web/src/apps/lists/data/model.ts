// What Lists' records look like (see aird/next/lists/records.py) and the pure
// outline logic the editor uses: the order items show in, which rows are
// visible, and the changes that indent, outdent, move or remove a branch.
//
// An outline is flat: items in order, each with a depth. An item's branch is
// the item and the deeper items right after it.
import { keyBetween, keysBetween } from './order';

export const SOURCE = 'lists';
export const ME = 'me';
/** Settings (manifest.ts): lists pinned to the top of the rail; lists whose finished lines are hidden. */
export const PINNED = 'lists.pinned';
export const HIDE_DONE = 'lists.hide_done';
export const MAX_DEPTH = 5;

export type ItemKind = 'checkbox' | 'bullet' | 'paragraph';
export const ITEM_KINDS: readonly ItemKind[] = ['checkbox', 'bullet', 'paragraph'];

export interface TagView {
  readonly id: number | null;
  readonly name: string;
  readonly label: string;
  readonly color: string;
}

/**
 * A chat that gives people access to a list (docs/chat-list-access-api.md):
 * the people in it when it was shared, or, with `follow`, whoever is in the
 * group now.
 */
export interface ListChat {
  readonly conversationId: string;
  /** The chat's name as the viewer sees it; '' when the viewer isn't in it. */
  readonly title: string;
  /** An end-to-end group's name, sealed in `chat:<id>` (title is then "a group"); '' otherwise. */
  readonly sealedTitle: string;
  readonly kind: 'group' | 'dm';
  /** Accepted members; 0 when the viewer isn't in the chat. */
  readonly members: number;
  /** The group carries the access: people who join get it, people who leave lose it. */
  readonly follow: boolean;
  /** The people this chat added to the list ([] with follow on). */
  readonly people: readonly string[];
  /** The viewer may turn follow on or off. */
  readonly canChange: boolean;
  /** The viewer is in this chat. */
  readonly mine: boolean;
}

/**
 * A group on a list's or line's people ("@@Family · 5 people"): a group chat,
 * an access tag or an organization group, whose members get access now and
 * later. `people` (the names) only for the group's own members; `state`
 * 'paused' when whoever added it has left it, 'gone' when it was deleted.
 */
export interface PeopleGroup {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly members: number;
  readonly state: 'ok' | 'paused' | 'gone';
  readonly people?: readonly string[];
}

export interface ListRecord {
  readonly id: string;
  readonly title: string;
  readonly notes: string;
  readonly kind: 'todo' | 'bullet';
  readonly visibility: 'public' | 'private';
  readonly organizer: string;
  readonly mine: boolean;
  readonly readOnly: boolean;
  readonly allowForward: boolean;
  readonly canEdit: boolean;
  readonly mayShare: boolean;
  readonly groupId: string | null;
  /** Everyone it is shared with (not the organizer): people invited one by one and the people chats added. */
  readonly participants: readonly string[];
  /** Chats that give access (absent from records saved before chats did). */
  readonly chats?: readonly ListChat[];
  readonly shareCount: number;
  readonly itemShareCount: number;
  readonly progress: { readonly done: number; readonly total: number };
  readonly active: boolean;
  readonly nextDue: string | null;
  readonly itemCount: number;
  readonly eventCount: number;
  readonly tags: readonly TagView[];
  readonly tagIds: readonly number[];
  readonly slug: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Groups on the list's people, and names excepted from them (absent from records saved before groups). */
  readonly groups?: readonly PeopleGroup[];
  readonly except?: readonly string[];
}

export interface GroupRecord {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly mine: boolean;
  readonly sortOrder: number;
  readonly position: number;
  readonly participants: readonly string[];
}

export interface ItemRecord {
  readonly id: string;
  readonly listId: string;
  readonly kind: ItemKind;
  readonly text: string;
  readonly done: boolean;
  readonly depth: number;
  readonly order: string;
  readonly collapsed: boolean;
  readonly labels: readonly string[];
  readonly notes: string;
  readonly dueAt: string | null;
  readonly remindAt: string | null;
  readonly members: readonly string[];
  /** Groups on the line's people (no names: a line reads the same for everyone) and names excepted from them. */
  readonly groups: readonly PeopleGroup[];
  readonly except: readonly string[];
  readonly eventCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ItemPatch = Partial<Pick<ItemRecord, 'kind' | 'text' | 'done' | 'depth' | 'order' | 'collapsed' | 'labels' | 'notes' | 'dueAt' | 'remindAt' | 'members'>>;

/** What a change may send for a line: its fields, and what isn't shown as sent. */
export type ItemSend = ItemPatch & {
  /** Group ids on the line's people (the record carries the groups: see PeopleGroup). */
  readonly groups?: readonly string[];
  readonly except?: readonly string[];
  /** Only when creating: keep the line's references but notify nobody (Undo of a delete, a copy). */
  readonly quiet?: boolean;
};

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
const stamp = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

const isRaw = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A list's chats, tolerant of missing or odd fields. */
export function chatsOf(list: { readonly chats?: unknown }): ListChat[] {
  if (!Array.isArray(list.chats)) return [];
  return list.chats.filter(isRaw).flatMap((raw) => {
    const conversationId = text(raw['conversationId']);
    if (!conversationId) return [];
    const members = typeof raw['members'] === 'number' && Number.isFinite(raw['members']) ? Math.max(0, Math.trunc(raw['members'])) : 0;
    return [
      {
        conversationId,
        title: text(raw['title']),
        sealedTitle: text(raw['sealedTitle']),
        kind: raw['kind'] === 'group' ? 'group' : 'dm',
        members,
        follow: raw['follow'] === true,
        people: strings(raw['people']),
        canChange: raw['canChange'] === true,
        mine: raw['mine'] !== false,
      },
    ];
  });
}

/** Groups on a people field, tolerant of missing or odd fields. */
export function groupsOf(raw: unknown): PeopleGroup[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRaw).flatMap((entry) => {
    const id = text(entry['id']);
    if (!id) return [];
    const state = entry['state'] === 'paused' || entry['state'] === 'gone' ? entry['state'] : 'ok';
    const members = typeof entry['members'] === 'number' && Number.isFinite(entry['members']) ? Math.max(0, Math.trunc(entry['members'])) : 0;
    const people = Array.isArray(entry['people']) ? strings(entry['people']) : undefined;
    return [{ id, kind: text(entry['kind']), name: text(entry['name']), members, state, ...(people ? { people } : {}) }];
  });
}

/** The people invited one by one: everyone it's shared with but the people chats added. */
export function soloPeople(participants: readonly string[], chats: readonly ListChat[]): string[] {
  const viaChat = new Set(chats.flatMap((chat) => chat.people.map((name) => name.toLowerCase())));
  return participants.filter((name) => !viaChat.has(name.toLowerCase()));
}

/** An item as the editor uses it, from whatever the engine holds (a pending create may lack fields). */
export function toItem(raw: Readonly<Record<string, unknown>>, listId: string): ItemRecord {
  const kind = ITEM_KINDS.includes(raw['kind'] as ItemKind) ? (raw['kind'] as ItemKind) : 'checkbox';
  const depth = typeof raw['depth'] === 'number' && Number.isFinite(raw['depth']) ? Math.max(0, Math.min(MAX_DEPTH, Math.trunc(raw['depth']))) : 0;
  return {
    id: text(raw['id']).replace(/^#/, ''),
    listId: text(raw['listId']) || listId,
    kind,
    text: text(raw['text']),
    done: kind === 'checkbox' && raw['done'] === true,
    depth,
    order: text(raw['order']),
    collapsed: raw['collapsed'] === true,
    labels: strings(raw['labels']),
    notes: text(raw['notes']),
    dueAt: kind === 'checkbox' ? stamp(raw['dueAt']) : null,
    remindAt: kind === 'checkbox' ? stamp(raw['remindAt']) : null,
    members: strings(raw['members']),
    groups: groupsOf(raw['groups']),
    except: strings(raw['except']),
    eventCount: typeof raw['eventCount'] === 'number' ? raw['eventCount'] : 0,
    createdAt: text(raw['createdAt']),
    updatedAt: text(raw['updatedAt']),
  };
}

function byText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** The server's order: order key, then age, then id (all compared as plain text). */
export function compareItems(a: ItemRecord, b: ItemRecord): number {
  return byText(a.order, b.order) || byText(a.createdAt || '~', b.createdAt || '~') || byText(a.id, b.id);
}

export function sortItems(items: readonly ItemRecord[]): ItemRecord[] {
  return [...items].sort(compareItems);
}

/** The index just after the branch that starts at `index`. */
export function branchEnd(items: readonly ItemRecord[], index: number): number {
  const base = items[index]?.depth ?? 0;
  let end = index + 1;
  while (end < items.length && (items[end]?.depth ?? 0) > base) end += 1;
  return end;
}

export function hasChildren(items: readonly ItemRecord[], index: number): boolean {
  return branchEnd(items, index) > index + 1;
}

export interface Row {
  readonly item: ItemRecord;
  /** Position among all items. */
  readonly index: number;
  readonly parent: boolean;
}

/** The rows on screen: not under a collapsed item, and without finished branches when they are hidden. */
export function visibleRows(items: readonly ItemRecord[], hideDone: boolean): Row[] {
  const rows: Row[] = [];
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (!item) break;
    if (hideDone && item.done) {
      index = branchEnd(items, index);
      continue;
    }
    const end = branchEnd(items, index);
    rows.push({ item, index, parent: end > index + 1 });
    index = item.collapsed ? end : index + 1;
  }
  return rows;
}

export type Updates = Record<string, ItemPatch>;

/** Indent a branch one step under the item above it, or null when it can't go deeper. */
export function indent(items: readonly ItemRecord[], index: number): Updates | null {
  const item = items[index];
  const above = items[index - 1];
  if (!item || !above || above.depth < item.depth) return null;
  const end = branchEnd(items, index);
  const branch = items.slice(index, end);
  if (branch.some((entry) => entry.depth + 1 > MAX_DEPTH)) return null;
  return Object.fromEntries(branch.map((entry) => [entry.id, { depth: entry.depth + 1 }]));
}

/** Outdent a branch one step, or null at the top level. */
export function outdent(items: readonly ItemRecord[], index: number): Updates | null {
  const item = items[index];
  if (!item || item.depth === 0) return null;
  const end = branchEnd(items, index);
  return Object.fromEntries(items.slice(index, end).map((entry) => [entry.id, { depth: Math.max(0, entry.depth - 1) }]));
}

/** New order keys that put the branch at `index` between the items at `before` and `before + 1`. */
function place(items: readonly ItemRecord[], index: number, after: ItemRecord | undefined, next: ItemRecord | undefined): Updates {
  const branch = items.slice(index, branchEnd(items, index));
  const keys = keysBetween(after?.order ?? null, next?.order ?? null, branch.length);
  return Object.fromEntries(branch.map((entry, at) => [entry.id, { order: keys[at] ?? entry.order }]));
}

/** Move a branch above the sibling branch before it, or null when it is the first under its parent. */
export function moveUp(items: readonly ItemRecord[], index: number): Updates | null {
  const item = items[index];
  if (!item) return null;
  let start = index - 1;
  while (start >= 0 && (items[start]?.depth ?? 0) > item.depth) start -= 1;
  const sibling = items[start];
  if (!sibling || sibling.depth < item.depth) return null;
  return place(items, index, items[start - 1], sibling);
}

/** Move a branch below the sibling branch after it, or null when it is the last under its parent. */
export function moveDown(items: readonly ItemRecord[], index: number): Updates | null {
  const item = items[index];
  if (!item) return null;
  const next = branchEnd(items, index);
  const sibling = items[next];
  if (!sibling || sibling.depth < item.depth) return null;
  const nextEnd = branchEnd(items, next);
  return place(items, index, items[nextEnd - 1], items[nextEnd]);
}

/**
 * Move a branch so it shows right after the item at `target` (-1: first), at `depth`
 * (clamped to what fits there). Null when nothing would change or it would land inside itself.
 */
export function moveTo(items: readonly ItemRecord[], index: number, target: number, depth: number): Updates | null {
  const item = items[index];
  if (!item) return null;
  const end = branchEnd(items, index);
  if (target >= index && target < end) return null;
  const after = target >= 0 ? items[target] : undefined;
  let nextIndex = target + 1;
  while (nextIndex >= index && nextIndex < end) nextIndex = end;
  const next = items[nextIndex];
  // Deeper than one under the item above is no outline; shallower than one above
  // the next item would leave that item two steps under this one.
  const highest = after ? after.depth + 1 : 0;
  const lowest = Math.min(highest, next ? Math.max(0, next.depth - 1) : 0);
  const fit = Math.max(lowest, Math.min(depth, highest));
  const shift = fit - item.depth;
  if (target === index - 1 && shift === 0) return null;
  const branch = items.slice(index, end);
  if (branch.some((entry) => entry.depth + shift > MAX_DEPTH || entry.depth + shift < 0)) return null;
  const keys = keysBetween(after?.order ?? null, next?.order ?? null, branch.length);
  const updates: Updates = {};
  branch.forEach((entry, at) => {
    updates[entry.id] = { order: keys[at] ?? entry.order, ...(shift ? { depth: entry.depth + shift } : {}) };
  });
  return updates;
}

/** Children outdented when their parent is removed alone (the server does the same). */
export function orphans(items: readonly ItemRecord[], index: number): Updates {
  const end = branchEnd(items, index);
  return Object.fromEntries(items.slice(index + 1, end).map((entry) => [entry.id, { depth: Math.max(0, entry.depth - 1) }]));
}

/** Where a new item goes after the item at `index`: as its first child when it shows children, else after its branch. */
export function slotAfter(items: readonly ItemRecord[], index: number): { readonly order: string; readonly depth: number } {
  const item = items[index];
  if (!item) return { order: keyBetween(items[items.length - 1]?.order ?? null, null), depth: 0 };
  if (!item.collapsed && hasChildren(items, index)) {
    return { order: keyBetween(item.order, items[index + 1]?.order ?? null), depth: item.depth + 1 };
  }
  const end = item.collapsed ? branchEnd(items, index) : index + 1;
  const last = items[end - 1] ?? item;
  return { order: keyBetween(last.order, items[end]?.order ?? null), depth: item.depth };
}

/** Where a new item goes before the item at `index`. */
export function slotBefore(items: readonly ItemRecord[], index: number): { readonly order: string; readonly depth: number } {
  const item = items[index];
  return { order: keyBetween(items[index - 1]?.order ?? null, item?.order ?? null), depth: item?.depth ?? 0 };
}

/** The new item's kind: the same as the one it follows, or the list's default. */
export function nextKind(list: Pick<ListRecord, 'kind'> | null, previous: ItemRecord | undefined): ItemKind {
  if (previous) return previous.kind;
  return list?.kind === 'bullet' ? 'bullet' : 'checkbox';
}

export function newItemId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // Pages served without TLS (a LAN address) have no randomUUID.
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Done and total among checkbox items, as the index shows them. */
export function progress(items: readonly ItemRecord[]): { done: number; total: number } {
  const boxes = items.filter((item) => item.kind === 'checkbox');
  return { done: boxes.filter((item) => item.done).length, total: boxes.length };
}

/** Lists in an order a rail can show: the reader's groups (in their order), then the rest. */
export function groupLists(lists: readonly ListRecord[], groups: readonly GroupRecord[]): { group: GroupRecord | null; lists: ListRecord[] }[] {
  const known = new Set(groups.map((group) => group.id));
  const sections: { group: GroupRecord | null; lists: ListRecord[] }[] = groups.map((group) => ({ group, lists: lists.filter((list) => list.groupId === group.id) }));
  sections.push({ group: null, lists: lists.filter((list) => !list.groupId || !known.has(list.groupId)) });
  return sections;
}

/** Whether a list matches the rail's search text (title, notes, tags, people). */
export function listMatches(list: ListRecord, needle: string): boolean {
  const wanted = needle.trim().toLowerCase();
  if (!wanted) return true;
  const hay = [list.title, list.notes, list.organizer, ...list.participants, ...list.tags.map((tag) => tag.label || tag.name)];
  return hay.some((part) => part.toLowerCase().includes(wanted));
}

/** Rows matching a search (text or notes) and/or an item tag, with their parents for context. */
export function filteredRows(items: readonly ItemRecord[], text: string, label: string | null): Row[] {
  const needle = text.trim().toLowerCase();
  const keep = new Set<number>();
  items.forEach((item, index) => {
    const textHit = !needle || item.text.toLowerCase().includes(needle) || item.notes.toLowerCase().includes(needle);
    const labelHit = !label || item.labels.includes(label);
    if (!textHit || !labelHit) return;
    keep.add(index);
    let depth = item.depth;
    for (let at = index - 1; at >= 0 && depth > 0; at -= 1) {
      const above = items[at];
      if (above && above.depth < depth) {
        keep.add(at);
        depth = above.depth;
      }
    }
  });
  return [...keep].sort((a, b) => a - b).flatMap((index) => {
    const item = items[index];
    return item ? [{ item, index, parent: hasChildren(items, index) }] : [];
  });
}

export interface PastedLine {
  readonly text: string;
  /** Steps in from the first pasted line. */
  readonly depth: number;
  readonly kind: ItemKind | null;
  readonly done: boolean;
}

/** Lines of pasted text as items: indentation (tabs or two spaces) nests them; "- [x]", "-", "*", "1." marks are read. */
export function parsePaste(text: string): PastedLine[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && !lines[lines.length - 1]?.trim()) lines.pop();
  while (lines.length && !lines[0]?.trim()) lines.shift();
  const parsed = lines
    .filter((line) => line.trim())
    .map((line) => {
      const lead = /^[\t ]*/.exec(line)?.[0] ?? '';
      const steps = [...lead].reduce((sum, char) => sum + (char === '\t' ? 2 : 1), 0);
      let rest = line.slice(lead.length);
      let kind: ItemKind | null = null;
      let done = false;
      const box = /^(?:[-*+]\s+)?\[([ xX])\]\s*/.exec(rest);
      if (box) {
        kind = 'checkbox';
        done = box[1] !== ' ';
        rest = rest.slice(box[0].length);
      } else {
        const mark = /^(?:[-*+•]|\d+[.)])\s+/.exec(rest);
        if (mark) {
          kind = 'bullet';
          rest = rest.slice(mark[0].length);
        }
      }
      return { text: rest.trimEnd(), steps, kind, done };
    });
  const base = Math.min(...parsed.map((line) => line.steps));
  return parsed.map((line) => ({ text: line.text, depth: Math.floor((line.steps - base) / 2), kind: line.kind, done: line.done }));
}

/** The list as Markdown: checkboxes as "- [ ]", bullets as "-", text lines as paragraphs. */
export function toMarkdown(title: string, notes: string, items: readonly ItemRecord[]): string {
  const out = [`# ${title}`];
  if (notes.trim()) out.push('', notes.trim());
  out.push('');
  for (const item of items) {
    const pad = '  '.repeat(item.depth);
    const body = item.text.replace(/\n/g, ' ');
    if (item.kind === 'checkbox') out.push(`${pad}- [${item.done ? 'x' : ' '}] ${body}`);
    else if (item.kind === 'bullet') out.push(`${pad}- ${body}`);
    else out.push(`${pad}${body}`);
  }
  return `${out.join('\n')}\n`;
}
