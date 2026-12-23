// The outline editor: one row per line, typed into directly (keys in
// outline/keys.ts, edits in outline/edits.ts). Rows can be dragged by their
// handle; phones get a key bar instead. Rows other people changed carry
// their marks (ui/who), removed items show as ghost rows where they were,
// and Show only changes folds the other rows into "… n more" breaks.
// References are typed into the line with the caret ('@', '$$', '%%' and the
// rest, or Ctrl/⌘+K): one set of suggestions follows the focused line, and a
// pick asks "Give people here access?" for the list's people.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TargetedPointerEvent } from 'preact';
import { useBreakpoint } from '@kit/layout';
import { Icon } from '@kit/icons';
import { useContextMenu } from '@kit/menu';
import { RefGuideButton, useRefInput } from '@kit/ref';
import { t, useMe } from '@shell';
import type { Removed } from '../data/activity';
import type { ItemRecord, ListRecord, Row } from '../data/model';
import { filteredRows, MAX_DEPTH, visibleRows } from '../data/model';
import { plannerOn } from '../data/tasks';
import { personOf, slotsOf } from '../data/who';
import { capturePeople, lineCapture } from './outline/capture';
import type { Caret, EditorContext } from './outline/edits';
import { addAfter, dropRow, isDraft, keepLine, leaveLine, mayEditItem } from './outline/edits';
import { KeyBar, LineRow } from './outline/LineRow';
import { lineEntries } from './outline/menu';
import { linePlace } from './outline/place';
import { useNextToast } from './outline/repeatTick';
import type { DropSpot } from './outline/view';
import { dropSpot, GUTTER_PX, INDENT_PX, parentsOf, placeCaret, useReveal, withFolds } from './outline/view';
import { GhostRow } from './who/GhostRow';
import type { WhoView } from './who/view';
import { EMPTY_VIEW } from './who/view';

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
  /** Who changed what: row marks, ghost rows of removed items. */
  readonly who?: WhoView;
  /** Show only changed rows; the rest fold into "… n more" breaks. */
  readonly onlyChanges?: boolean;
  readonly onRestore?: (removed: Removed) => void;
  /** Scroll to this line (opening its parents); a new seq scrolls again. */
  readonly jump?: { readonly id: string; readonly seq: number } | null;
  /** Lines someone mentioned you in. */
  readonly mentioned?: ReadonlySet<string>;
}

const NONE: ReadonlySet<string> = new Set();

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

/** Where the caret may go without leaving a new empty line for good: a dialog, menu or picker opened from it. */
const ASIDE = 'dialog, [role="dialog"], [role="menu"], [role="listbox"]';

/** The caret left a line: whether it is still with it (back in it, on one of its buttons, or in something opened from it). */
function stillWith(line: HTMLLIElement | undefined): boolean {
  const active = document.activeElement;
  if (!active || active === document.body) return false;
  return (line?.contains(active) ?? false) || active.closest(ASIDE) !== null;
}

function Foot({ ctx, filtering, narrowed, onGuide }: Readonly<{ ctx: EditorContext; filtering: boolean; narrowed: boolean; onGuide: () => void }>) {
  const { rows, items } = ctx;
  if (filtering) return rows.length ? null : <p class="lists-quiet">{t('lists.find.none')}</p>;
  if (narrowed) return null;
  return (
    <>
      {!rows.length && items.length ? <p class="lists-quiet">{t('lists.allDone')}</p> : null}
      {ctx.list.canEdit ? (
        <div class="lists-add-row">
          <button type="button" class="lists-add" onClick={() => addAfter(ctx, rows[rows.length - 1] ?? null)}>
            <Icon name="plus" size={16} />
            {items.length ? t('lists.item.add') : t('lists.item.addFirst')}
          </button>
          {/* ⓘ: the signs a line can hold. */}
          <RefGuideButton onOpen={onGuide} size="sm" />
        </div>
      ) : null}
    </>
  );
}

/** Whether a task's menu offers "Send to chat": the Planner is on and this person has Chat (plugin `direct_messages`). */
function useSendToChat(planner: boolean): boolean {
  const hasChat = useMe()?.plugins['direct_messages'] === true;
  return planner && hasChat;
}

/** Scroll to a line asked for (the Activity panel), opening the parents it is under first. */
function useJump(jump: OutlineProps['jump'], items: readonly ItemRecord[], rowOf: (id: string) => HTMLElement | undefined, opened: ReadonlySet<string>, open: (ids: readonly string[]) => void): void {
  const done = useRef(0);
  useLayoutEffect(() => {
    if (!jump || done.current === jump.seq) return;
    const parents = parentsOf(items, jump.id);
    if (!parents) return;
    const closed = parents.filter((id) => !opened.has(id) && items.find((item) => item.id === id)?.collapsed);
    if (closed.length) {
      open(closed);
      return;
    }
    const row = rowOf(jump.id);
    if (!row) return;
    done.current = jump.seq;
    row.scrollIntoView?.({ block: 'center' });
  }, [jump?.seq, items, opened]);
}

export function Outline({ list, items, me, hideDone, find, label, target, onDetails, who = EMPTY_VIEW, onlyChanges = false, onRestore, jump = null, mentioned = NONE }: Readonly<OutlineProps>) {
  const filtering = find.trim() !== '' || label !== null;
  const narrowed = filtering || onlyChanges;
  const phone = useBreakpoint() === 'phone';
  // Folding for people who can't change the list: this device only.
  const [localFold, setLocalFold] = useState<ReadonlySet<string>>(new Set());
  // Parents opened on this device to show a line the Activity panel pointed at.
  const [jumpOpened, setJumpOpened] = useState<ReadonlySet<string>>(new Set());
  // "… n more" breaks opened while showing only changes (closed again each time it is turned on).
  const [gapsOpened, setGapsOpened] = useState<ReadonlySet<string>>(new Set());
  const gapsFor = useRef(onlyChanges);
  if (gapsFor.current !== onlyChanges) {
    gapsFor.current = onlyChanges;
    if (gapsOpened.size) setGapsOpened(new Set());
  }
  const [focused, setFocused] = useState<string | null>(null);
  const [drag, setDrag] = useState<DropSpot | null>(null);
  const fields = useRef(new Map<string, HTMLTextAreaElement>());
  const lines = useRef(new Map<string, HTMLLIElement>());
  const box = useRef<HTMLUListElement>(null);
  const want = useRef<{ readonly id: string; readonly at: Caret } | null>(null);
  const menu = useContextMenu();
  const rowOf = (id: string) => lines.current.get(id);
  const { revealed, flash } = useReveal(target, items, rowOf);
  const opened = useMemo(() => (jumpOpened.size ? new Set([...revealed, ...jumpOpened]) : revealed), [revealed, jumpOpened]);
  useJump(jump, items, rowOf, opened, (ids) => setJumpOpened(new Set([...jumpOpened, ...ids])));
  useNextToast(items);
  const shown = useMemo(() => withFolds(items, list.canEdit, localFold, opened), [items, list.canEdit, localFold, opened]);
  const visible = useMemo(() => (filtering ? filteredRows(shown, find, label) : visibleRows(shown, hideDone)), [shown, filtering, find, label, hideDone]);
  // Ghost rows stay out of finding: they aren't lines.
  const slots = useMemo(() => slotsOf(visible, filtering ? [] : who.ghosts, onlyChanges, who.changed, gapsOpened), [visible, filtering, who.ghosts, onlyChanges, who.changed, gapsOpened]);
  const rows = useMemo(() => (onlyChanges ? slots.flatMap((slot) => (slot.kind === 'row' ? [slot.row] : [])) : visible), [onlyChanges, slots, visible]);

  // A line asked for focus before it was on screen (a new one): focus it now.
  useLayoutEffect(() => {
    const wanted = want.current;
    const field = wanted ? fields.current.get(wanted.id) : undefined;
    if (!wanted || !field) return;
    want.current = null;
    placeCaret(field, wanted.at);
  });

  // Planner: task lines read their words as they are typed, and show who has them.
  const planner = plannerOn();
  const sendToChat = useSendToChat(planner);
  const lineReader = useMemo(() => (planner ? lineCapture(list, me, capturePeople(list, who.people)) : null), [planner, list, me, who.people]);
  const ctx: EditorContext = {
    list,
    me,
    capture: lineReader,
    nameOf: (username) => personOf(who.people, username).name || username,
    items,
    shown,
    rows,
    structure: list.canEdit && !narrowed,
    focusOn: (id, at) => {
      const field = fields.current.get(id);
      if (field) placeCaret(field, at);
      else want.current = { id, at };
    },
    valueOf: (item) => fields.current.get(item.id)?.value ?? item.text,
    blur: (id) => fields.current.get(id)?.blur(),
    onDetails: (id) => {
      keepLine(list.id, id);
      onDetails(id);
    },
    foldHere: (id) => setLocalFold(toggled(localFold, id)),
  };
  const latest = useRef(ctx);
  latest.current = ctx;

  // A new empty line the caret left: removed once the caret is surely elsewhere (edits.ts leaveLine).
  const leaving = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = leaving.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  const left = (id: string, gone: boolean) => {
    const timers = leaving.current;
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (!gone || !isDraft(list.id, id)) return;
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        if (!stillWith(lines.current.get(id))) leaveLine(latest.current, id);
      }, 0),
    );
  };
  // A press on a line's own buttons (its checkbox, menu or handle) keeps it, even empty.
  const pressed = (event: PointerEvent) => {
    const target = event.target as HTMLElement | null;
    if (!target || target.tagName === 'TEXTAREA') return;
    const id = target.closest<HTMLElement>('.lists-item[data-id]')?.dataset['id'];
    if (id) keepLine(list.id, id);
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
    keepLine(list.id, row.item.id);
    const entries = lineEntries(ctx, row, { sendToChat });
    if (at instanceof HTMLElement) menu.openFrom(at, entries, t('lists.item.actions'));
    else menu.openAt(at, entries, t('lists.item.actions'));
  };

  const focusChange = (id: string, on: boolean) => {
    left(id, !on);
    setFocused((current) => {
      if (on) return id;
      return current === id ? null : current;
    });
  };

  const focusedRow = rows.find((row) => row.item.id === focused);
  const lone = ctx.structure && rows.length === 1;
  // One set of suggestions, on whichever line has (or last had: Ctrl/⌘+K's picker takes the focus) the caret.
  const lastLine = useRef<string | null>(null);
  if (focused) lastLine.current = focused;
  const refBox = useRef<HTMLTextAreaElement | null>(null);
  refBox.current = lastLine.current ? (fields.current.get(lastLine.current) ?? null) : null;
  const focusedItem = lastLine.current ? items.find((item) => item.id === lastLine.current) : undefined;
  const members = focusedItem?.members.join('\n') ?? '';
  const place = useMemo(() => (focusedItem ? linePlace(list, focusedItem) : null), [list, focusedItem?.id, members]);
  const refs = useRefInput(refBox, { place, disabled: !focusedItem || !mayEditItem(list, focusedItem, me) });

  return (
    <div class="lists-outline-wrap">
      {slots.length ? (
        <ul class="lists-outline" ref={box} aria-label={t('lists.outline.label')} data-dragging={drag ? '' : undefined} onPointerDown={pressed}>
          {slots.map((slot) => {
            if (slot.kind === 'ghost') {
              return <GhostRow key={`ghost:${slot.ghost.key}`} ghost={slot.ghost} people={who.people} canRestore={list.canEdit && onRestore !== undefined} onRestore={(removed) => onRestore?.(removed)} />;
            }
            if (slot.kind === 'gap') {
              return (
                <li key={`gap:${slot.key}`} class="lists-gap">
                  <button type="button" class="lists-gap-button" onClick={() => setGapsOpened(new Set([...gapsOpened, slot.key]))}>
                    {t('lists.who.more', { count: slot.count })}
                  </button>
                </li>
              );
            }
            const { row } = slot;
            return (
              <LineRow
                key={row.item.id}
                ctx={ctx}
                row={row}
                flash={flash === row.item.id}
                dragged={drag?.id === row.item.id}
                grip={ctx.structure && !phone}
                hint={lone && !row.item.text}
                change={who.rows.get(row.item.id) ?? null}
                editing={focused === row.item.id}
                mentioned={mentioned.has(row.item.id)}
                register={register}
                onFocusChange={focusChange}
                onGrip={startDrag}
                onMenu={openMenu}
              />
            );
          })}
          {drag ? <li class="lists-drop" aria-hidden="true" style={{ top: `${drag.top}px`, left: `${GUTTER_PX + Math.min(drag.depth, MAX_DEPTH) * INDENT_PX}px` }} /> : null}
        </ul>
      ) : null}
      <Foot ctx={ctx} filtering={filtering} narrowed={narrowed} onGuide={refs.openGuide} />
      {phone && focusedRow && ctx.structure ? <KeyBar ctx={ctx} row={focusedRow} /> : null}
      {refs.ui}
      {menu.element}
    </div>
  );
}
