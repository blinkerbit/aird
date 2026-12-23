// Planner: a task line read as it is typed (lib/planner/capture.ts). While the
// caret is in it, what the words say shows as chips under it ("Fri 26 Dec,
// 17:00", "Ben", "High priority"); ✕ on a chip keeps those words as words.
// Enter moves the parts into the task's fields and leaves the rest as its
// text; a toast offers Undo, which puts the words and the fields back. Nothing
// leaves the text without having been shown.
import { signal } from '@preact/signals';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import type { Capture, CapturePart, CapturePerson } from '@lib/planner/capture';
import { capture, captureFields, partKey } from '@lib/planner/capture';
import { formatLocale, localTimeZone } from '@lib/time';
import { t } from '@shell';
import type { ItemRecord, ItemSend, ItemShown, ListRecord } from '../../data/model';
import { changeItems, dropText } from '../../data/store';
import type { EditorContext } from './edits';
import { mayEditItem } from './edits';

export interface LineCapture {
  /** What a task line's words say (null: not a task line, nothing found, or nothing would be left). */
  readonly read: (item: ItemRecord, value: string) => Capture | null;
  /** ✕ on a chip: those words stay words in this line. */
  readonly keep: (item: ItemRecord, value: string, part: CapturePart) => void;
}

/** Parts kept as words, by list and line. */
const kept = signal<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
const keyOf = (listId: string, itemId: string) => `${listId}\n${itemId}`;

const ICONS: Readonly<Record<CapturePart['kind'], string>> = { due: 'calendar', start: 'calendar-days', repeat: 'refresh', remind: 'bell', person: 'user', priority: 'flag', label: 'hash' };

/** The reader for one list: its people are who @name may name. */
export function lineCapture(list: ListRecord, me: string, people: readonly CapturePerson[]): LineCapture {
  return {
    read: (item, value) => {
      if (item.kind !== 'checkbox' || !mayEditItem(list, item, me) || !value.trim()) return null;
      const found = capture(value, { now: Date.now(), zone: localTimeZone(), locale: formatLocale(), people, keep: kept.value.get(keyOf(list.id, item.id)) ?? [] });
      return found.parts.length && found.text ? found : null;
    },
    keep: (item, value, part) => {
      const key = keyOf(list.id, item.id);
      const next = new Map(kept.value);
      next.set(key, new Set([...(next.get(key) ?? []), partKey(value, part)]));
      kept.value = next;
    },
  };
}

/** Forget kept words (tests). */
export function resetKept(): void {
  kept.value = new Map();
}

/** The chips under a line being typed. */
export function CaptureChips({ found, onKeep }: Readonly<{ found: Capture; onKeep: (part: CapturePart) => void }>) {
  return (
    // The caret stays in the line while a chip's ✕ is pressed.
    <div class="lists-capture" role="group" aria-label={t('lists.capture.label')} onPointerDown={(event) => event.preventDefault()}>
      {found.parts.map((part) => (
        <span key={`${part.kind}:${part.start}`} class="lists-capture-chip" data-kind={part.kind}>
          <Icon name={ICONS[part.kind]} size={12} />
          <span>{part.label}</span>
          <button type="button" class="lists-capture-keep" aria-label={t('lists.capture.keep', { what: part.label })} title={t('lists.capture.keepHint')} onClick={() => onKeep(part)}>
            <Icon name="x" size={12} />
          </button>
        </span>
      ))}
      <span class="lists-capture-hint">{t('lists.capture.enter')}</span>
    </div>
  );
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const union = (a: readonly string[], b: readonly string[]) => [...a, ...b.filter((name) => !a.some((have) => have.toLowerCase() === name.toLowerCase()))];

/** The fields a capture sets on a line, and the line's fields before (for Undo). */
export function capturePatch(item: ItemRecord, found: Capture, zone: string): { readonly patch: ItemSend; readonly before: ItemSend; readonly shown: ItemShown } {
  const fields = captureFields(found.parts, zone);
  const patch: Mutable<ItemSend> = { text: found.text };
  const before: Mutable<ItemSend> = { text: item.text };
  const shown: Mutable<ItemShown> = {};
  if (fields.dueAt !== undefined) {
    patch.dueAt = fields.dueAt;
    patch.dueDate = fields.dueDate ?? null;
    before.dueAt = item.dueAt;
    before.dueDate = item.dueDate;
  }
  if (fields.startAt !== undefined) {
    patch.startAt = fields.startAt;
    before.startAt = item.startAt;
  }
  if (fields.repeat !== undefined) {
    patch.repeat = fields.repeat;
    before.repeat = item.repeat;
  }
  if (fields.remindAt !== undefined) {
    patch.remindAt = fields.remindAt;
    before.remindAt = item.remindAt;
  }
  if (fields.priority !== undefined) {
    patch.priority = fields.priority;
    before.priority = item.priority;
  }
  if (fields.labels) {
    patch.labels = union(item.labels, fields.labels);
    before.labels = item.labels;
  }
  if (fields.assignees) {
    const users = union(
      item.assignees.map((person) => person.user),
      fields.assignees,
    );
    patch.assignees = users;
    before.assignees = item.assignees.map((person) => person.user);
    shown.assignees = users.map((user) => item.assignees.find((person) => person.user === user) ?? { user, doneAt: null });
  }
  return { patch, before, shown };
}

/** Enter in a task line with chips: the parts go into its fields; Undo puts the words back. */
export function applyCapture(ctx: EditorContext, item: ItemRecord, found: Capture): void {
  const listId = ctx.list.id;
  const { patch, before, shown } = capturePatch(item, found, localTimeZone());
  dropText(listId, item.id);
  changeItems(listId, { update: { [item.id]: patch }, label: t('lists.capture.change'), shown: { [item.id]: shown } });
  toast({
    message: t('lists.capture.done', { parts: found.parts.map((part) => part.label).join(', ') }),
    undo: () => {
      const back = before.assignees ? { assignees: before.assignees.map((user) => item.assignees.find((person) => person.user === user) ?? { user, doneAt: null }) } : {};
      changeItems(listId, { update: { [item.id]: before }, label: t('lists.capture.undo'), shown: { [item.id]: back } });
    },
  });
}

/** The people a list's lines may name: its organizer and participants, with the names known. */
export function capturePeople(list: ListRecord, names: ReadonlyMap<string, { readonly name: string }>): CapturePerson[] {
  return [...new Set([list.organizer, ...list.participants].filter(Boolean))].map((username) => ({ username, name: names.get(username.toLowerCase())?.name ?? '' }));
}
