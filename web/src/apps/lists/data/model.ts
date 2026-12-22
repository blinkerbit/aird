// What Lists' records look like (see aird/next/lists/records.py) and the pure
// outline logic the editor uses: the order items show in, which rows are
// visible, and the changes that indent, outdent, move or remove a branch.
//
// An outline is flat: items in order, each with a depth. An item's branch is
// the item and the deeper items right after it.
import type { Assignee, ListRole, ListView, TaskPriority, TaskStatus } from '@lib/planner/types';
import { keyBetween, keysBetween } from './order';

export const SOURCE = 'lists';
export const ME = 'me';
/** Settings (manifest.ts): lists pinned to the top of the rail; lists whose finished lines are hidden. */
export const PINNED = 'lists.pinned';
export const HIDE_DONE = 'lists.hide_done';
export const MAX_DEPTH = 5;

export type ItemKind = 'checkbox' | 'bullet' | 'paragraph';
export const ITEM_KINDS: readonly ItemKind[] = ['checkbox', 'bullet', 'paragraph'];
export const STATUSES: readonly TaskStatus[] = ['todo', 'doing', 'blocked', 'done'];
export const PRIORITIES: readonly TaskPriority[] = ['none', 'low', 'normal', 'high', 'urgent'];
export const VIEWS: readonly ListView[] = ['outline', 'board', 'timeline', 'workload'];
export const ROLES: readonly ListRole[] = ['owner', 'editor', 'commenter', 'viewer'];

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
  /** End-to-end (e2ee flag only). */
  readonly e2e?: boolean;
  // Planner (docs/planner-api.md §3, §5, §7); absent from servers without it.
  /** The reader's own role. */
  readonly role?: ListRole;
  /** Participants' roles, for the owner only. */
  readonly roles?: Readonly<Record<string, ListRole>>;
  /** The view everyone starts in. */
  readonly view?: ListView;
  /** Calendar entries of an end-to-end list say "Aird task". */
  readonly hideCalendarTitles?: boolean;
  /** Offered under New from template, hidden from the rail. */
  readonly isTemplate?: boolean;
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
  // Task fields (docs/planner-api.md §2): defaults on lines of other kinds and from servers without them.
  readonly status: TaskStatus;
  readonly priority: TaskPriority;
  readonly startAt: string | null;
  /** 'YYYY-MM-DD' when the task has a day but no time (dueAt is 09:00 that day). */
  readonly dueDate: string | null;
  /** RRULE body, or null. */
  readonly repeat: string | null;
  readonly assignees: readonly Assignee[];
  readonly allMustFinish: boolean;
  /** Lines of the same list it waits for. */
  readonly blockedBy: readonly string[];
  readonly commentCount: number;
  /** The server's count of the checkboxes under it (the outline works it out itself as it changes). */
  readonly subtasks: { readonly done: number; readonly total: number } | null;
}

export type ItemPatch = Partial<
  Pick<
    ItemRecord,
    'kind' | 'text' | 'done' | 'depth' | 'order' | 'collapsed' | 'labels' | 'notes' | 'dueAt' | 'remindAt' | 'members' | 'status' | 'priority' | 'startAt' | 'dueDate' | 'repeat' | 'allMustFinish' | 'blockedBy'
  >
>;

/** What a change may send for a line: its fields, and what isn't shown as sent. */
export type ItemSend = ItemPatch & {
  /** Group ids on the line's people (the record carries the groups: see PeopleGroup). */
  readonly groups?: readonly string[];
  readonly except?: readonly string[];
  /** Only when creating: keep the line's references but notify nobody (Undo of a delete, a copy). */
  readonly quiet?: boolean;
  /** Usernames: the whole list of assignees. */
  readonly assignees?: readonly string[];
  /** The reader takes the task, drops it, or finishes (or un-finishes) their own part. */
  readonly take?: boolean;
  readonly drop?: boolean;
  readonly finish?: boolean;
  /** End-to-end lists: the task's words for its calendar entries (e2ee/write.ts adds it as lines change). */
  readonly calendarTitle?: string;
};

/** What the outline shows of a change before the server has it (the assignees as the record has them). */
export type ItemShown = ItemPatch & { readonly assignees?: readonly Assignee[] };

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
const stamp = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

const isRaw = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const oneOf = <T extends string>(value: unknown, choices: readonly T[], fallback: T): T => (choices.includes(value as T) ? (value as T) : fallback);

/** Assignees, tolerant of odd entries (a bare username counts as not finished). */
export function assigneesOf(raw: unknown): Assignee[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): Assignee[] => {
    if (typeof entry === 'string') return entry ? [{ user: entry, doneAt: null }] : [];
    if (!isRaw(entry) || typeof entry['user'] !== 'string' || !entry['user']) return [];
    return [{ user: entry['user'], doneAt: stamp(entry['doneAt']) }];
  });
}

function subtasksOf(raw: unknown): ItemRecord['subtasks'] {
  if (!isRaw(raw)) return null;
  const done = Number(raw['done']);
  const total = Number(raw['total']);
  return Number.isFinite(done) && Number.isFinite(total) && total > 0 ? { done: Math.max(0, done), total } : null;
}

/** Done and status are one thing (docs/planner-api.md §2): done is done; not done is never 'done'. */
export function statusFor(done: boolean, status: TaskStatus): TaskStatus {
  if (done) return 'done';
  return status === 'done' ? 'todo' : status;
}

type TaskParts = Pick<ItemRecord, 'status' | 'priority' | 'startAt' | 'dueDate' | 'repeat' | 'assignees' | 'allMustFinish' | 'blockedBy' | 'commentCount' | 'subtasks'>;

const NOT_A_TASK: TaskParts = { status: 'todo', priority: 'none', startAt: null, dueDate: null, repeat: null, assignees: [], allMustFinish: false, blockedBy: [], commentCount: 0, subtasks: null };

/** The task fields of a raw line (defaults for other kinds). */
function taskFields(raw: Readonly<Record<string, unknown>>, kind: ItemKind, done: boolean): TaskParts {
  const priority = oneOf<TaskPriority>(raw['priority'], PRIORITIES, 'none');
  const commentCount = typeof raw['commentCount'] === 'number' && raw['commentCount'] > 0 ? raw['commentCount'] : 0;
  if (kind !== 'checkbox') return { ...NOT_A_TASK, priority, commentCount };
  const day = raw['dueDate'];
  const dueDate = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && stamp(raw['dueAt']) ? day : null;
  return {
    status: statusFor(done, oneOf<TaskStatus>(raw['status'], STATUSES, 'todo')),
    priority,
    startAt: stamp(raw['startAt']),
    dueDate,
    repeat: typeof raw['repeat'] === 'string' && raw['repeat'] ? raw['repeat'] : null,
    assignees: assigneesOf(raw['assignees']),
    allMustFinish: raw['allMustFinish'] === true,
    blockedBy: strings(raw['blockedBy']),
    commentCount,
    subtasks: subtasksOf(raw['subtasks']),
  };
}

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
  const done = kind === 'checkbox' && raw['done'] === true;
  return {
    id: text(raw['id']).replace(/^#/, ''),
    listId: text(raw['listId']) || listId,
    kind,
    text: text(raw['text']),
    done,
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
    ...taskFields(raw, kind, done),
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
