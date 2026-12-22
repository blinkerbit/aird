// One line of the outline: drag handle, fold button, checkbox or bullet, the
// text field, its detail chips, who changed it (if someone did since you
// looked, or just now) and its menu button. References in the text show as
// chips while the line isn't being edited (the raw '$$groceries' while it is);
// a press on a chip opens its peek, anywhere else on the text starts editing.
// A dot marks a line someone mentioned you in.
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TargetedPointerEvent } from 'preact';
import { IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { RefText } from '@kit/ref';
import { findTokens } from '@lib/refs';
import { t } from '@shell';
import { fullWhen, isOverdue, whenLabel } from '../../data/format';
import type { ItemRecord, Row } from '../../data/model';
import { flushText, typeText } from '../../data/store';
import type { EditorContext } from './edits';
import { mayTick } from '../../data/tasks';
import { CaptureChips } from './capture';
import { indentRow, mayEditItem, moveRow, outdentRow, pasteLines, toggleDone, toggleFold } from './edits';
import { TaskChips, waitedOn } from './TaskChips';
import { RowMark } from '../who/RowMark';
import type { RowChange } from '../who/view';
import { onLineKey } from './keys';
import { fit } from './view';

export interface LineRowProps {
  readonly ctx: EditorContext;
  readonly row: Row;
  readonly flash: boolean;
  readonly dragged: boolean;
  /** Show the drag handle (editors, not on phones). */
  readonly grip: boolean;
  /** The list's only line, still empty: show a hint. */
  readonly hint: boolean;
  /** Someone else changed it since you looked, or just now. */
  readonly change?: RowChange | null;
  /** The caret is in this line (its references show as typed, not as chips). */
  readonly editing?: boolean;
  /** Someone mentioned you in this line (unread when the list was opened). */
  readonly mentioned?: boolean;
  readonly register: (id: string, field: HTMLTextAreaElement | null, line: HTMLLIElement | null) => void;
  readonly onFocusChange: (id: string, focused: boolean) => void;
  readonly onGrip: (row: Row, event: TargetedPointerEvent<HTMLButtonElement>) => void;
  readonly onMenu: (row: Row, at: HTMLElement | { readonly x: number; readonly y: number }) => void;
}

function Fold({ ctx, row }: Readonly<{ ctx: EditorContext; row: Row }>) {
  if (!row.parent) return <span class="lists-fold-space" />;
  const { item } = row;
  return (
    <button type="button" class="lists-fold" aria-expanded={!item.collapsed} aria-label={t(item.collapsed ? 'lists.item.unfold' : 'lists.item.fold')} onClick={() => toggleFold(ctx, item)}>
      <Icon name={item.collapsed ? 'chevron-right' : 'chevron-down'} size={14} />
    </button>
  );
}

function doneLabel(item: ItemRecord): string {
  return t(item.done ? 'lists.item.markUndone' : 'lists.item.markDone', { text: item.text || t('lists.item.empty') });
}

function Mark({ ctx, item, editable }: Readonly<{ ctx: EditorContext; item: ItemRecord; editable: boolean }>) {
  if (item.kind === 'bullet') return <span class="lists-bullet" aria-hidden="true" />;
  if (item.kind === 'paragraph') return <span class="lists-para" aria-hidden="true" />;
  // Planner: commenters tick the tasks they have; on one everyone must finish the tick is your own part.
  const may = ctx.capture ? mayTick(ctx.list, item, ctx.me) : editable;
  const mine = item.allMustFinish ? item.assignees.find((person) => person.user.toLowerCase() === ctx.me.toLowerCase()) : undefined;
  const checked = ctx.capture && mine ? mine.doneAt !== null || item.done : item.done;
  return <input type="checkbox" class="checkbox checkbox-sm checkbox-primary lists-box" checked={checked} disabled={!may} aria-label={doneLabel(item)} onChange={() => toggleDone(ctx, item)} />;
}

function Meta({ ctx, item }: Readonly<{ ctx: EditorContext; item: ItemRecord }>) {
  const open = () => ctx.onDetails(item.id);
  const reminder = item.remindAt !== null && item.remindAt !== item.dueAt;
  return (
    <span class="lists-meta">
      {item.dueAt ? (
        <button type="button" class="lists-chip" data-tone={isOverdue(item.dueAt, item.done) ? 'error' : undefined} title={fullWhen(item.dueAt)} onClick={open}>
          <Icon name="calendar" size={12} />
          {whenLabel(item.dueAt)}
        </button>
      ) : null}
      {reminder ? (
        <button type="button" class="lists-chip" title={fullWhen(item.remindAt)} onClick={open}>
          <Icon name="bell" size={12} />
          {whenLabel(item.remindAt)}
        </button>
      ) : null}
      {item.labels.map((name) => (
        <span key={name} class="lists-chip" data-tone="tag">
          #{name}
        </span>
      ))}
      {item.members.length ? (
        <button type="button" class="lists-chip" title={item.members.join(', ')} onClick={open}>
          <Icon name="users" size={12} />
          {item.members.length}
        </button>
      ) : null}
      {item.eventCount ? (
        <button type="button" class="lists-chip" title={t('lists.item.meetings', { count: item.eventCount })} onClick={open}>
          <Icon name="calendar-clock" size={12} />
          {item.eventCount}
        </button>
      ) : null}
      {item.notes.trim() ? (
        <button type="button" class="lists-chip" title={item.notes} aria-label={t('lists.item.hasNotes')} onClick={open}>
          <Icon name="file-text" size={12} />
        </button>
      ) : null}
      {ctx.capture ? <TaskChips ctx={ctx} item={item} /> : null}
    </span>
  );
}

/** What a changed row adds to its <li>: the person's colour, the change, a live wash, and hover for its history. */
function changeProps(change: RowChange | null, hover: boolean, setHover: (on: boolean) => void) {
  if (!change) return { class: 'lists-item', ...(hover ? { onPointerLeave: () => setHover(false) } : {}) };
  return {
    class: `lists-item ${change.colour}`,
    'data-change': change.change ?? undefined,
    'data-live': change.live ? '' : undefined,
    'data-wash': change.live?.washing ? change.live.turn : undefined,
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType === 'mouse') setHover(true);
    },
    onPointerLeave: () => setHover(false),
  };
}

/** The text with its references as chips; a press anywhere but a chip puts the caret in the line. */
function ShownText({ text, onEdit }: Readonly<{ text: string; onEdit: (() => void) | null }>) {
  return (
    // The line's own field takes the keyboard (it stays focusable): this is for the pointer.
    <div
      class="lists-text lists-text-shown"
      data-editable={onEdit ? '' : undefined}
      onClick={(event) => {
        if (!onEdit || (event.target as HTMLElement).closest('[data-ref-chip], button, a')) return;
        onEdit();
      }}
    >
      <RefText text={text} />
    </div>
  );
}

export function LineRow({ ctx, row, flash, dragged, grip, hint, change = null, editing = false, mentioned = false, register, onFocusChange, onGrip, onMenu }: Readonly<LineRowProps>) {
  const { item } = row;
  const listId = ctx.list.id;
  const editable = mayEditItem(ctx.list, item, ctx.me);
  const field = useRef<HTMLTextAreaElement | null>(null);
  const line = useRef<HTMLLIElement | null>(null);
  // The mouse is over a changed row: its history shows after a moment.
  const [hover, setHover] = useState(false);
  const chips = useMemo(() => findTokens(item.text).length > 0, [item.text]) && !editing;
  // Planner: what the words being typed say, as chips under the line.
  const found = editing && ctx.capture ? ctx.capture.read(item, item.text) : null;
  useLayoutEffect(() => fit(field.current), [item.text, chips]);
  useLayoutEffect(() => {
    register(item.id, field.current, line.current);
    return () => register(item.id, null, null);
  }, [item.id]);

  return (
    <li
      ref={line}
      {...changeProps(change, hover, setHover)}
      data-id={item.id}
      data-kind={item.kind}
      data-done={item.done ? '' : undefined}
      data-flash={flash ? '' : undefined}
      data-dragged={dragged ? '' : undefined}
      data-mentioned={mentioned ? '' : undefined}
      data-waited={waitedOn.value.has(item.id) ? '' : undefined}
      style={{ '--depth': String(item.depth) }}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(row, { x: event.clientX, y: event.clientY });
      }}
    >
      {grip ? (
        <button type="button" class="lists-grip" aria-label={t('lists.item.drag')} title={t('lists.item.drag')} tabIndex={-1} onPointerDown={(event) => onGrip(row, event)}>
          <Icon name="grip" size={14} />
        </button>
      ) : null}
      <span class="lists-gutter">
        <Fold ctx={ctx} row={row} />
        <Mark ctx={ctx} item={item} editable={editable} />
      </span>
      <textarea
        ref={field}
        class="lists-text"
        data-chips={chips ? '' : undefined}
        rows={1}
        value={item.text}
        readOnly={!editable}
        spellcheck
        placeholder={hint ? t('lists.item.placeholder') : undefined}
        aria-label={t('lists.item.text')}
        onInput={(event) => {
          fit(event.currentTarget);
          typeText(listId, item.id, event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.isComposing) return;
          const { value, selectionStart: start, selectionEnd: end } = event.currentTarget;
          if (onLineKey(ctx, row, { key: event.key, alt: event.altKey, shift: event.shiftKey, mod: event.ctrlKey || event.metaKey, value, start, end })) event.preventDefault();
        }}
        onPaste={(event) => {
          const { value, selectionStart: start, selectionEnd: end } = event.currentTarget;
          if (pasteLines(ctx, row, { value, start, end }, event.clipboardData?.getData('text/plain') ?? '')) event.preventDefault();
        }}
        onFocus={() => onFocusChange(item.id, true)}
        onBlur={() => {
          flushText(listId, item.id);
          onFocusChange(item.id, false);
        }}
      />
      {chips ? (
        <ShownText
          text={item.text}
          onEdit={() => {
            const box = field.current;
            if (!box) return;
            box.focus();
            box.setSelectionRange(box.value.length, box.value.length);
          }}
        />
      ) : null}
      {found ? <CaptureChips found={found} onKeep={(part) => ctx.capture?.keep(item, item.text, part)} /> : null}
      {mentioned ? <span class="lists-mention-dot" role="img" aria-label={t('lists.mention.line')} title={t('lists.mention.line')} /> : null}
      <Meta ctx={ctx} item={item} />
      {change ? <RowMark change={change} text={item.text} hover={hover} /> : null}
      <IconButton icon="more" label={t('lists.item.actions')} size="xs" variant="ghost" class="lists-item-menu" aria-haspopup="menu" onClick={(event) => onMenu(row, event.currentTarget)} />
    </li>
  );
}

/** Phones: the outline's keys as buttons while a line is being edited. */
export function KeyBar({ ctx, row }: Readonly<{ ctx: EditorContext; row: Row }>) {
  const { item } = row;
  return (
    // Keep the caret in the line while a button is pressed.
    <div class="lists-keybar" role="toolbar" aria-label={t('lists.keybar')} onPointerDown={(event) => event.preventDefault()}>
      <IconButton icon="chevron-left" label={t('lists.item.outdent')} size="sm" variant="ghost" onClick={() => outdentRow(ctx, row)} />
      <IconButton icon="chevron-right" label={t('lists.item.indent')} size="sm" variant="ghost" onClick={() => indentRow(ctx, row)} />
      <IconButton icon="chevron-up" label={t('lists.item.moveUp')} size="sm" variant="ghost" onClick={() => moveRow(ctx, row, -1)} />
      <IconButton icon="chevron-down" label={t('lists.item.moveDown')} size="sm" variant="ghost" onClick={() => moveRow(ctx, row, 1)} />
      {item.kind === 'checkbox' ? <IconButton icon="check" label={doneLabel(item)} size="sm" variant="ghost" pressed={item.done} onClick={() => toggleDone(ctx, item)} /> : null}
      <IconButton icon="info" label={t('lists.item.details')} size="sm" variant="ghost" onClick={() => ctx.onDetails(item.id)} />
    </div>
  );
}
