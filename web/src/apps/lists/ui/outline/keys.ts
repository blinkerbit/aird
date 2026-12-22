// Keys in a line. Each handler checks its own key and says whether it used
// it (so the field shouldn't); the first one that does wins.
//
// Enter splits the line (or adds one), Shift+Enter breaks it, Tab and
// Shift+Tab indent and outdent with the children, Backspace at the start
// outdents or joins the line above, Delete at the end joins the line below,
// Alt+Shift+Up/Down move the branch, Up/Down at the first/last text line go to
// the next line, Ctrl+Enter ticks a checkbox, Ctrl+. folds, Alt+Enter opens the
// details and Escape leaves the line. In a task line with chips (Planner:
// outline/capture.tsx), Enter first moves what they say into the task's
// fields; with the caret at the end it then starts a new line too.
import type { Row } from '../../data/model';
import { flushText } from '../../data/store';
import { applyCapture } from './capture';
import type { EditorContext } from './edits';
import { indentRow, join, moveRow, outdentRow, removeEmpty, rowIndex, split, toggleDone, toggleFold } from './edits';

export interface KeyPress {
  readonly key: string;
  readonly alt: boolean;
  readonly shift: boolean;
  /** Ctrl, or Cmd on a Mac. */
  readonly mod: boolean;
  /** The field's text and selection. */
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

type Handler = (ctx: EditorContext, row: Row, press: KeyPress) => boolean;

const plain = (press: KeyPress) => !press.alt && !press.shift && !press.mod;
const neighbour = (ctx: EditorContext, row: Row, step: -1 | 1) => ctx.rows[rowIndex(ctx, row.item.id) + step];

const details: Handler = (ctx, row, press) => {
  if (press.key !== 'Enter' || !press.alt) return false;
  flushText(ctx.list.id, row.item.id);
  ctx.onDetails(row.item.id);
  return true;
};

const tick: Handler = (ctx, row, press) => {
  if (press.key !== 'Enter' || !press.mod) return false;
  toggleDone(ctx, row.item);
  return true;
};

const enter: Handler = (ctx, row, press) => {
  if (press.key !== 'Enter' || press.shift) return false;
  const found = ctx.capture?.read(row.item, press.value) ?? null;
  if (found) {
    applyCapture(ctx, row.item, found);
    const atEnd = press.start === press.value.length && press.end === press.start;
    if (atEnd && ctx.structure) split(ctx, { ...row, item: { ...row.item, text: found.text } }, found.text, found.text.length, found.text.length);
    else ctx.focusOn(row.item.id, 'end');
    return true;
  }
  if (ctx.structure) split(ctx, row, press.value, press.start, press.end);
  return true;
};

const tab: Handler = (ctx, row, press) => {
  // Without editing rights Tab moves on, as everywhere.
  if (press.key !== 'Tab' || press.mod || press.alt || !ctx.structure) return false;
  if (press.shift) outdentRow(ctx, row);
  else indentRow(ctx, row);
  return true;
};

const backspace: Handler = (ctx, row, press) => {
  if (press.key !== 'Backspace' || press.start !== 0 || press.end !== 0 || press.mod || !ctx.structure) return false;
  if (row.item.depth > 0) {
    outdentRow(ctx, row);
    return true;
  }
  if (!press.value) {
    removeEmpty(ctx, row);
    return true;
  }
  const above = neighbour(ctx, row, -1);
  if (!above) return false;
  join(ctx, above.item, row.item, ctx.valueOf(above.item), press.value);
  return true;
};

const del: Handler = (ctx, row, press) => {
  if (press.key !== 'Delete' || press.start !== press.value.length || press.end !== press.start || press.mod || !ctx.structure) return false;
  const below = neighbour(ctx, row, 1);
  if (!below || below.item.depth > row.item.depth + 1) return false;
  join(ctx, row.item, below.item, press.value, ctx.valueOf(below.item));
  return true;
};

const move: Handler = (ctx, row, press) => {
  if ((press.key !== 'ArrowUp' && press.key !== 'ArrowDown') || !press.alt || !press.shift) return false;
  flushText(ctx.list.id, row.item.id);
  if (moveRow(ctx, row, press.key === 'ArrowUp' ? -1 : 1)) ctx.focusOn(row.item.id, press.start);
  return true;
};

const up: Handler = (ctx, row, press) => {
  // Only from the field's first text line; above that the caret moves inside it.
  if (press.key !== 'ArrowUp' || !plain(press) || press.value.slice(0, press.start).includes('\n')) return false;
  const above = neighbour(ctx, row, -1);
  if (!above) return false;
  ctx.focusOn(above.item.id, 'end');
  return true;
};

const down: Handler = (ctx, row, press) => {
  if (press.key !== 'ArrowDown' || !plain(press) || press.value.slice(press.end).includes('\n')) return false;
  const below = neighbour(ctx, row, 1);
  if (!below) return false;
  ctx.focusOn(below.item.id, 'start');
  return true;
};

const fold: Handler = (ctx, row, press) => {
  if (!press.mod || press.key !== '.') return false;
  if (row.parent) toggleFold(ctx, row.item);
  return true;
};

const escape: Handler = (ctx, row, press) => {
  if (press.key !== 'Escape') return false;
  ctx.blur(row.item.id);
  return true;
};

const HANDLERS: readonly Handler[] = [details, tick, enter, tab, backspace, del, move, up, down, fold, escape];

/** Act on a key pressed in a line; true when it was used. */
export function onLineKey(ctx: EditorContext, row: Row, press: KeyPress): boolean {
  return HANDLERS.some((handler) => handler(ctx, row, press));
}
