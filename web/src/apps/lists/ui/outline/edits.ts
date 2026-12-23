// What the outline editor does to lines. Each edit is one change sent through
// the store (so it shows at once, is undoable from the outbox and survives a
// reload); the editor hands in what it shows (EditorContext).
import type { MessageKey } from '@contracts/ui';
import { toast } from '@kit/toast';
import { t } from '@shell';
import type { ItemKind, ItemPatch, ItemRecord, ItemSend, ListRecord, Row, Updates } from '../../data/model';
import { branchEnd, indent, MAX_DEPTH, moveTo, newItemId, nextKind, orphans, outdent, parsePaste, slotAfter, slotBefore } from '../../data/model';
import { keysBetween } from '../../data/order';
import { changeItems, copyOf, dropText, recreate, waitingText } from '../../data/store';
import { mayTick, tickTask } from '../../data/tasks';
import type { LineCapture } from './capture';
import { expectNext } from './repeatTick';

/** Where to put the caret in a line: a position, or its start or end. */
export type Caret = number | 'start' | 'end';

export interface EditorContext {
  readonly list: ListRecord;
  readonly me: string;
  /** Every line in order, as stored. */
  readonly items: readonly ItemRecord[];
  /** The same lines with this device's folds. */
  readonly shown: readonly ItemRecord[];
  /** The lines on screen. */
  readonly rows: readonly Row[];
  /** Lines can be added, moved and removed here (the list's editors, while not finding). */
  readonly structure: boolean;
  readonly focusOn: (id: string, at: Caret) => void;
  /** What a line's field holds now, typing not sent yet included. */
  readonly valueOf: (item: ItemRecord) => string;
  readonly blur: (id: string) => void;
  readonly onDetails: (id: string) => void;
  /** Fold or unfold on this device only (people who can't change the list). */
  readonly foldHere: (id: string) => void;
  /** Planner: due days, people, priority and tags read from a task's words as it is typed (null: off). */
  readonly capture: LineCapture | null;
  /** A person's name, for avatars (Planner). */
  readonly nameOf?: (username: string) => string;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether `me` may change this line's text and details. */
export function mayEditItem(list: ListRecord, item: ItemRecord, me: string): boolean {
  return list.canEdit || (!list.readOnly && item.members.some((name) => same(name, me)));
}

/** Notes, a due time, people, meetings, tags or task fields: what joining two lines would lose. */
export function hasDetails(item: ItemRecord): boolean {
  return (
    item.members.length > 0 ||
    item.eventCount > 0 ||
    item.notes.trim() !== '' ||
    item.labels.length > 0 ||
    item.dueAt !== null ||
    item.assignees.length > 0 ||
    item.commentCount > 0 ||
    item.priority !== 'none' ||
    item.blockedBy.length > 0 ||
    item.startAt !== null
  );
}

export function rowIndex(ctx: EditorContext, id: string): number {
  return ctx.rows.findIndex((row) => row.item.id === id);
}

function send(ctx: EditorContext, update: Updates | null, label: MessageKey): boolean {
  if (!update || !Object.keys(update).length) return false;
  changeItems(ctx.list.id, { update, label: t(label) });
  return true;
}

export function toggleDone(ctx: EditorContext, item: ItemRecord): void {
  if (item.kind !== 'checkbox') return;
  const planner = ctx.capture !== null;
  if (!(planner ? mayTick(ctx.list, item, ctx.me) : mayEditItem(ctx.list, item, ctx.me))) return;
  // A task everyone must finish: the tick is the reader's own part.
  if (tickTask(ctx.list, item, ctx.me, planner)) return;
  if (planner) expectNext(item);
  changeItems(ctx.list.id, { update: { [item.id]: { done: !item.done } }, label: t(item.done ? 'lists.change.undone' : 'lists.change.done') });
}

export function toggleFold(ctx: EditorContext, item: ItemRecord): void {
  if (!ctx.list.canEdit) {
    ctx.foldHere(item.id);
    return;
  }
  changeItems(ctx.list.id, { update: { [item.id]: { collapsed: !item.collapsed } }, label: t('lists.change.fold') });
}

export function setKind(ctx: EditorContext, item: ItemRecord, kind: ItemKind): void {
  if (item.kind === kind) return;
  changeItems(ctx.list.id, { update: { [item.id]: { kind } }, label: t('lists.change.kind') });
}

export function indentRow(ctx: EditorContext, row: Row): boolean {
  return ctx.structure && send(ctx, indent(ctx.items, row.index), 'lists.change.indent');
}

export function outdentRow(ctx: EditorContext, row: Row): boolean {
  return ctx.structure && send(ctx, outdent(ctx.items, row.index), 'lists.change.outdent');
}

/** The visible line above at the same depth, unless a shallower one comes first. */
function siblingAbove(ctx: EditorContext, row: Row): Row | null {
  const { depth } = row.item;
  for (let index = rowIndex(ctx, row.item.id) - 1; index >= 0; index -= 1) {
    const above = ctx.rows[index];
    if (!above || above.item.depth < depth) return null;
    if (above.item.depth === depth) return above;
  }
  return null;
}

/** The visible line below the branch at the same depth, unless a shallower one comes first. */
function siblingBelow(ctx: EditorContext, row: Row): Row | null {
  const { depth } = row.item;
  const end = branchEnd(ctx.items, row.index);
  for (let index = rowIndex(ctx, row.item.id) + 1; index < ctx.rows.length; index += 1) {
    const below = ctx.rows[index];
    if (!below) return null;
    if (below.index < end) continue;
    if (below.item.depth < depth) return null;
    if (below.item.depth === depth) return below;
  }
  return null;
}

/** Move a line with its children past the next visible sibling above or below. */
export function moveRow(ctx: EditorContext, row: Row, step: -1 | 1): boolean {
  if (!ctx.structure) return false;
  const { depth } = row.item;
  if (step < 0) {
    const above = siblingAbove(ctx, row);
    return above !== null && send(ctx, moveTo(ctx.items, row.index, above.index - 1, depth), 'lists.change.move');
  }
  const below = siblingBelow(ctx, row);
  return below !== null && send(ctx, moveTo(ctx.items, row.index, branchEnd(ctx.items, below.index) - 1, depth), 'lists.change.move');
}

/** Drop a dragged line (with its children) after item `target` (-1: first), at `depth`. */
export function dropRow(ctx: EditorContext, row: Row, target: number, depth: number): void {
  if (ctx.structure) send(ctx, moveTo(ctx.items, row.index, target, depth), 'lists.change.move');
}

// ---------------------------------------------------------------- new empty lines

/**
 * Lines made empty here by Enter or "Add a line", the caret in them. One the
 * caret leaves still empty, with nothing else on it, goes again (leaveLine),
 * so ending a list with Enter, Escape or a click elsewhere leaves no blank
 * line behind. A line stops being one when the caret leaves it with words in
 * it, when its menu, buttons or details are used (keepLine), or when Enter in
 * it, still empty, makes another line (a gap made on purpose).
 */
const drafts = new Set<string>();
const draftKey = (listId: string, id: string) => `${listId}\n${id}`;

function markDraft(listId: string, id: string): void {
  drafts.add(draftKey(listId, id));
}

export function isDraft(listId: string, id: string): boolean {
  return drafts.has(draftKey(listId, id));
}

/** The line is wanted as it is (its menu, a button on it or its details were used). */
export function keepLine(listId: string, id: string): void {
  drafts.delete(draftKey(listId, id));
}

/** The caret has left a line: one made here that is still empty (and has nothing else on it) is removed, quietly. */
export function leaveLine(ctx: EditorContext, id: string): boolean {
  if (!drafts.delete(draftKey(ctx.list.id, id))) return false;
  const item = ctx.items.find((entry) => entry.id === id);
  if (!item || !ctx.structure || ctx.valueOf(item).trim() || hasDetails(item)) return false;
  removeLines(ctx, [item], true);
  return true;
}

/** An empty line after `row` (or at the end), focused. */
export function addAfter(ctx: EditorContext, row: Row | null): void {
  if (!ctx.list.canEdit) return;
  const index = row ? row.index : ctx.items.length - 1;
  const slot = slotAfter(ctx.shown, index);
  const id = newItemId();
  const kind = nextKind(ctx.list, row?.item ?? ctx.items[ctx.items.length - 1]);
  changeItems(ctx.list.id, { create: { [id]: { text: '', kind, depth: slot.depth, order: slot.order } }, label: t('lists.change.add') });
  markDraft(ctx.list.id, id);
  ctx.focusOn(id, 'start');
}

/** The children of removed lines move up a level (as the server does). */
function orphanMoves(items: readonly ItemRecord[], gone: ReadonlySet<string>): Record<string, ItemPatch> {
  const moved: Record<string, ItemPatch> = {};
  for (const id of gone) {
    const index = items.findIndex((entry) => entry.id === id);
    for (const [child, patch] of Object.entries(orphans(items, index))) if (!gone.has(child)) moved[child] = patch;
  }
  return moved;
}

/** Remove lines; their children move up a level. Unless `quiet`, a toast offers Undo. */
export function removeLines(ctx: EditorContext, gone: readonly ItemRecord[], quiet: boolean): void {
  if (!gone.length) return;
  const listId = ctx.list.id;
  const ids = new Set(gone.map((item) => item.id));
  const moved = orphanMoves(ctx.items, ids);
  for (const id of ids) {
    dropText(listId, id);
    keepLine(listId, id);
  }
  changeItems(listId, { update: moved, destroy: [...ids], label: t('lists.change.delete') });
  if (quiet) return;
  const restore: Record<string, ItemPatch> = {};
  for (const id of Object.keys(moved)) {
    const before = ctx.items.find((item) => item.id === id);
    if (before) restore[id] = { depth: before.depth };
  }
  toast({
    message: gone.length === 1 ? t('lists.deleted.one') : t('lists.deleted.many', { count: gone.length }),
    undo: () => {
      changeItems(listId, { create: Object.fromEntries(gone.map((item) => [item.id, recreate(item)])), update: restore, label: t('lists.change.restore') });
    },
  });
}

/**
 * Copy a line and the lines under it, right after them (Duplicate). The copy
 * keeps its references; nobody is notified again, and people, due times and
 * meetings stay with the original.
 */
export function duplicateBranch(ctx: EditorContext, row: Row): string | null {
  if (!ctx.structure) return null;
  const end = branchEnd(ctx.items, row.index);
  const branch = ctx.items.slice(row.index, end);
  if (!branch.length) return null;
  const keys = keysBetween(ctx.items[end - 1]?.order ?? null, ctx.items[end]?.order ?? null, branch.length);
  const create: Record<string, ItemSend> = {};
  let first: string | null = null;
  branch.forEach((item, at) => {
    const id = newItemId();
    first ??= id;
    create[id] = copyOf({ ...item, text: ctx.valueOf(item) }, keys[at] ?? item.order);
  });
  changeItems(ctx.list.id, { create, label: t('lists.change.duplicate') });
  if (first) ctx.focusOn(first, 'end');
  return first;
}

/** Remove a line and everything under it. */
export function removeBranch(ctx: EditorContext, row: Row): void {
  removeLines(ctx, ctx.items.slice(row.index, branchEnd(ctx.items, row.index)), false);
}

/** Backspace in an empty line: remove it and go to the line above (or below). */
export function removeEmpty(ctx: EditorContext, row: Row): void {
  if (hasDetails(row.item)) {
    toast({ message: t('lists.joinBlocked') });
    return;
  }
  const at = rowIndex(ctx, row.item.id);
  const above = ctx.rows[at - 1];
  const below = ctx.rows[at + 1];
  removeLines(ctx, [row.item], true);
  if (above) ctx.focusOn(above.item.id, 'end');
  else if (below) ctx.focusOn(below.item.id, 'start');
}

/** Enter on an empty last line ends the list: the caret leaves it. */
function endsList(ctx: EditorContext, row: Row, value: string): boolean {
  const last = ctx.rows[ctx.rows.length - 1];
  return !value && last?.item.id === row.item.id && row.item.depth === 0 && ctx.rows.length > 1;
}

/** Enter at the start of a line: an empty line above it; the caret stays. */
function insertAbove(ctx: EditorContext, row: Row): void {
  const slot = slotBefore(ctx.items, row.index);
  changeItems(ctx.list.id, { create: { [newItemId()]: { text: '', kind: row.item.kind, depth: row.item.depth, order: slot.order } }, label: t('lists.change.add') });
  ctx.focusOn(row.item.id, 0);
}

/** Enter in a line: split it at the caret into a new line below. */
export function split(ctx: EditorContext, row: Row, value: string, start: number, end: number): void {
  const { item } = row;
  if (!value.trim() && item.depth > 0) {
    outdentRow(ctx, row);
    return;
  }
  if (endsList(ctx, row, value)) {
    ctx.blur(item.id);
    return;
  }
  if (start === 0 && end === 0 && value) {
    insertAbove(ctx, row);
    return;
  }
  const id = newItemId();
  const after = value.slice(end);
  const slot = slotAfter(ctx.shown, row.index);
  const changed = after !== '' || start !== end || waitingText(ctx.list.id, item.id) !== undefined;
  dropText(ctx.list.id, item.id);
  changeItems(ctx.list.id, {
    create: { [id]: { text: after, kind: item.kind, depth: slot.depth, order: slot.order } },
    ...(changed ? { update: { [item.id]: { text: value.slice(0, start) } } } : {}),
    label: t('lists.change.add'),
  });
  // Enter in an empty new line that makes another: the gap is wanted.
  if (!value.trim()) keepLine(ctx.list.id, item.id);
  if (!after) markDraft(ctx.list.id, id);
  ctx.focusOn(id, 'start');
}

/** Join `lower` onto the end of `upper` (Backspace at a line's start, Delete at its end). */
export function join(ctx: EditorContext, upper: ItemRecord, lower: ItemRecord, upperValue: string, lowerValue: string): boolean {
  if (!ctx.list.canEdit) return false;
  if (hasDetails(lower)) {
    toast({ message: t('lists.joinBlocked') });
    return false;
  }
  const index = ctx.items.findIndex((item) => item.id === lower.id);
  dropText(ctx.list.id, upper.id);
  dropText(ctx.list.id, lower.id);
  keepLine(ctx.list.id, lower.id);
  changeItems(ctx.list.id, { update: { ...orphans(ctx.items, index), [upper.id]: { text: upperValue + lowerValue } }, destroy: [lower.id], label: t('lists.change.join') });
  ctx.focusOn(upper.id, upperValue.length);
  return true;
}

/** Where pasted lines go: where Enter would put a new line (first child of an open parent, else after the branch). */
function pastePlace(ctx: EditorContext, row: Row): { readonly after: string; readonly before: string | null; readonly depth: number } {
  const { item } = row;
  const end = branchEnd(ctx.shown, row.index);
  if (!item.collapsed && end > row.index + 1) return { after: item.order, before: ctx.shown[row.index + 1]?.order ?? null, depth: item.depth + 1 };
  return { after: ctx.shown[end - 1]?.order ?? item.order, before: ctx.shown[end]?.order ?? null, depth: item.depth };
}

/**
 * Paste of several lines into a line: the first joins the text before the
 * caret, the rest become lines (indents and checkboxes kept), the last with
 * the text after the caret. False when it is an ordinary paste.
 */
export function pasteLines(ctx: EditorContext, row: Row, field: { readonly value: string; readonly start: number; readonly end: number }, text: string): boolean {
  if (!ctx.structure || !text.includes('\n')) return false;
  const [first, ...rest] = parsePaste(text);
  if (!first || !rest.length) return false;
  const { item } = row;
  const place = pastePlace(ctx, row);
  const orders = keysBetween(place.after, place.before, rest.length);
  const create: Record<string, ItemPatch> = {};
  let depth = item.depth;
  let lastId = item.id;
  rest.forEach((line, index) => {
    lastId = newItemId();
    depth = Math.max(0, Math.min(MAX_DEPTH, place.depth + line.depth - first.depth, depth + 1));
    const kind = line.kind ?? item.kind;
    const lineText = index === rest.length - 1 ? line.text + field.value.slice(field.end) : line.text;
    create[lastId] = { text: lineText, kind, depth, order: orders[index] ?? place.after, ...(kind === 'checkbox' && line.done ? { done: true } : {}) };
  });
  dropText(ctx.list.id, item.id);
  changeItems(ctx.list.id, { create, update: { [item.id]: { text: field.value.slice(0, field.start) + first.text } }, label: t('lists.change.paste') });
  ctx.focusOn(lastId, 'end');
  return true;
}
