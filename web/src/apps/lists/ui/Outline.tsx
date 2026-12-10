// The outline editor: one row per line, typed into directly (keys in
// outline/keys.ts, edits in outline/edits.ts). Rows can be dragged by their
// handle; phones get a key bar instead.
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TargetedPointerEvent } from 'preact';
import { useBreakpoint } from '@kit/layout';
import { Icon } from '@kit/icons';
import { useContextMenu } from '@kit/menu';
import { t } from '@shell';
import type { ItemRecord, ListRecord, Row } from '../data/model';
import { filteredRows, MAX_DEPTH, visibleRows } from '../data/model';
import type { Caret, EditorContext } from './outline/edits';
import { addAfter, dropRow } from './outline/edits';
import { KeyBar, LineRow } from './outline/LineRow';
import { lineEntries } from './outline/menu';
import type { DropSpot } from './outline/view';
import { dropSpot, GUTTER_PX, INDENT_PX, placeCaret, useReveal, withFolds } from './outline/view';

export { mayEditItem } from './outline/edits';

export interface OutlineProps {
  readonly list: ListRecord;
  readonly items: readonly ItemRecord[];
  readonly me: string;
  readonly hideDone: boolean;
  /** Find text and item tag: show only matching lines (with their parents). */
  readonly find: string;
  readonly label: string | null;
  /** A line to show (from ?note=): unfolded, scrolled to and marked. */
  readonly target: string | null;
  readonly onDetails: (id: string) => void;
}

function toggled(set: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Follow a drag from the handle's pointer down to its release. */
function follow(handle: HTMLElement, pointerId: number, onMove: (x: number, y: number) => void, onEnd: (dropped: boolean) => void): void {
  handle.setPointerCapture(pointerId);
  const move = (event: PointerEvent) => onMove(event.clientX, event.clientY);
  const end = (event: PointerEvent) => {
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    onEnd(event.type === 'pointerup');
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}

function Foot({ ctx, filtering }: Readonly<{ ctx: EditorContext; filtering: boolean }>) {
  const { rows, items } = ctx;
  if (filtering) return rows.length ? null : <p class="lists-quiet">{t('lists.find.none')}</p>;
  return (
    <>
      {!rows.length && items.length ? <p class="lists-quiet">{t('lists.allDone')}</p> : null}
      {ctx.list.canEdit ? (
        <button type="button" class="lists-add" onClick={() => addAfter(ctx, rows[rows.length - 1] ?? null)}>
          <Icon name="plus" size={16} />
          {items.length ? t('lists.item.add') : t('lists.item.addFirst')}
        </button>
      ) : null}
    </>
  );
}

export function Outline({ list, items, me, hideDone, find, label, target, onDetails }: Readonly<OutlineProps>) {
  const filtering = find.trim() !== '' || label !== null;
  const phone = useBreakpoint() === 'phone';
  // Folding for people who can't change the list: this device only.
  const [localFold, setLocalFold] = useState<ReadonlySet<string>>(new Set());
  const [focused, setFocused] = useState<string | null>(null);
  const [drag, setDrag] = useState<DropSpot | null>(null);
  const fields = useRef(new Map<string, HTMLTextAreaElement>());
  const lines = useRef(new Map<string, HTMLLIElement>());
  const box = useRef<HTMLUListElement>(null);
  const want = useRef<{ readonly id: string; readonly at: Caret } | null>(null);
  const menu = useContextMenu();
  const rowOf = (id: string) => lines.current.get(id);
  const { revealed, flash } = useReveal(target, items, rowOf);
  const shown = useMemo(() => withFolds(items, list.canEdit, localFold, revealed), [items, list.canEdit, localFold, revealed]);
  const rows = useMemo(() => (filtering ? filteredRows(shown, find, label) : visibleRows(shown, hideDone)), [shown, filtering, find, label, hideDone]);

  // A line asked for focus before it was on screen (a new one): focus it now.
  useLayoutEffect(() => {
    const wanted = want.current;
    const field = wanted ? fields.current.get(wanted.id) : undefined;
    if (!wanted || !field) return;
    want.current = null;
    placeCaret(field, wanted.at);
  });

  const ctx: EditorContext = {
    list,
    me,
    items,
    shown,
    rows,
    structure: list.canEdit && !filtering,
    focusOn: (id, at) => {
      const field = fields.current.get(id);
      if (field) placeCaret(field, at);
      else want.current = { id, at };
    },
    valueOf: (item) => fields.current.get(item.id)?.value ?? item.text,
    blur: (id) => fields.current.get(id)?.blur(),
    onDetails,
    foldHere: (id) => setLocalFold(toggled(localFold, id)),
  };

  const register = (id: string, field: HTMLTextAreaElement | null, line: HTMLLIElement | null) => {
    if (field) fields.current.set(id, field);
    else fields.current.delete(id);
    if (line) lines.current.set(id, line);
    else lines.current.delete(id);
  };

  const startDrag = (row: Row, event: TargetedPointerEvent<HTMLButtonElement>) => {
    const outline = box.current;
    if (!ctx.structure || event.button !== 0 || !outline) return;
    event.preventDefault();
    let spot = dropSpot(ctx, row, outline, rowOf, event.clientX, event.clientY);
    setDrag(spot);
    follow(
      event.currentTarget,
      event.pointerId,
      (x, y) => {
        spot = dropSpot(ctx, row, outline, rowOf, x, y);
        setDrag(spot);
      },
      (dropped) => {
        setDrag(null);
        if (dropped) dropRow(ctx, row, spot.target, spot.depth);
      },
    );
  };

  const openMenu = (row: Row, at: HTMLElement | { readonly x: number; readonly y: number }) => {
    const entries = lineEntries(ctx, row);
    if (at instanceof HTMLElement) menu.openFrom(at, entries, t('lists.item.actions'));
    else menu.openAt(at, entries, t('lists.item.actions'));
  };

  const focusChange = (id: string, on: boolean) =>
    setFocused((current) => {
      if (on) return id;
      return current === id ? null : current;
    });

  const focusedRow = rows.find((row) => row.item.id === focused);
  const lone = ctx.structure && rows.length === 1;

  return (
    <div class="lists-outline-wrap">
      {rows.length ? (
        <ul class="lists-outline" ref={box} aria-label={t('lists.outline.label')} data-dragging={drag ? '' : undefined}>
          {rows.map((row) => (
            <LineRow
              key={row.item.id}
              ctx={ctx}
              row={row}
              flash={flash === row.item.id}
              dragged={drag?.id === row.item.id}
              grip={ctx.structure && !phone}
              hint={lone && !row.item.text}
              register={register}
              onFocusChange={focusChange}
              onGrip={startDrag}
              onMenu={openMenu}
            />
          ))}
          {drag ? <li class="lists-drop" aria-hidden="true" style={{ top: `${drag.top}px`, left: `${GUTTER_PX + Math.min(drag.depth, MAX_DEPTH) * INDENT_PX}px` }} /> : null}
        </ul>
      ) : null}
      <Foot ctx={ctx} filtering={filtering} />
      {phone && focusedRow && ctx.structure ? <KeyBar ctx={ctx} row={focusedRow} /> : null}
      {menu.element}
    </div>
  );
}
