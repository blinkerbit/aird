// Planner: add a task in words ("call vendor fri 5pm @ben !high"). What the
// words say shows as chips while typing (✕ keeps them as words); Add puts the
// task at the end of the chosen list with those fields, sealed first on an
// end-to-end list. Used by My tasks' add box, and by planner.add-task (a
// chat message's "Add as task", a poll's "Make a task") through openQuickAdd.
import { useMemo, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import { Select, TextField } from '@kit/field';
import { toast } from '@kit/toast';
import type { Capture, CapturePart } from '@lib/planner/capture';
import { capture, captureFields, partKey } from '@lib/planner/capture';
import { formatLocale, localTimeZone } from '@lib/time';
import { navigate, t, useSetting } from '@shell';
import type { ItemSend, ListRecord } from '../data/model';
import { newItemId, sortItems, toItem } from '../data/model';
import { keyBetween } from '../data/order';
import { changeItems, refusal, useIndex } from '../data/store';
import { lineUrl } from '../e2ee/write';
import { CaptureChips, capturePeople } from './outline/capture';

/** The list the add box last added to, on this device. */
export const ADD_LIST_SETTING = 'planner.add_list';

/** Lists a task may be added to: those you can edit, not templates. */
export function addableLists(lists: readonly ListRecord[]): ListRecord[] {
  return lists.filter((list) => list.canEdit && !list.isTemplate);
}

/** Read the words for a list (its people are who @name names). */
export function readTask(text: string, list: ListRecord | null, keep: readonly string[] = []): Capture {
  return capture(text, { now: Date.now(), zone: localTimeZone(), locale: formatLocale(), people: list ? capturePeople(list, new Map()) : [], keep });
}

/** The new line's fields: the words left, and what the parts set (`owner`: who has it when the words name nobody). */
export function taskFields(found: Capture, fallback: string, owner?: string): ItemSend {
  const fields = captureFields(found.parts, localTimeZone());
  let assignees = fields.assignees;
  if (!assignees?.length && owner) assignees = [owner];
  return {
    text: found.text || fallback.trim(),
    kind: 'checkbox',
    depth: 0,
    ...(fields.dueAt !== undefined ? { dueAt: fields.dueAt, dueDate: fields.dueDate ?? null } : {}),
    ...(fields.startAt !== undefined ? { startAt: fields.startAt } : {}),
    ...(fields.repeat !== undefined ? { repeat: fields.repeat } : {}),
    ...(fields.remindAt !== undefined ? { remindAt: fields.remindAt } : {}),
    ...(fields.priority !== undefined ? { priority: fields.priority } : {}),
    ...(fields.labels ? { labels: fields.labels } : {}),
    ...(assignees ? { assignees } : {}),
  };
}

/** Where a new line goes: after the list's last line (asked for now, so it lands at the end). */
async function endOf(listId: string): Promise<string> {
  const reply = await getLines(listId);
  const items = sortItems(reply.map((raw) => toItem(raw, listId)));
  return keyBetween(items[items.length - 1]?.order ?? null, null);
}

async function getLines(listId: string): Promise<readonly Readonly<Record<string, unknown>>[]> {
  const reply = await getEngine().http.post<{ list?: readonly Readonly<Record<string, unknown>>[] }>('/api/next/lists/get', { type: 'ListItem', account: listId, ids: null });
  return reply.list ?? [];
}

/** Add a task to the end of a list; resolves once it is on its way (the engine sends it when online). */
export async function addTask(list: ListRecord, found: Capture, typed: string, owner?: string): Promise<{ readonly listId: string; readonly itemId: string }> {
  const order = await endOf(list.id);
  const itemId = newItemId();
  const handle = changeItems(list.id, { create: { [itemId]: { ...taskFields(found, typed, owner), order } }, label: t('lists.change.add') });
  await handle.queued;
  return { listId: list.id, itemId };
}

export interface QuickAddProps {
  readonly initial?: string;
  /** The list to add to; null: the last one used, else the first you can edit. */
  readonly listId?: string | null;
  /** Called with where the task went (null: not added). */
  readonly onDone?: (added: { readonly listId: string; readonly itemId: string } | null) => void;
  /** A single line with a list picker beside it (My tasks), or a form (the dialog). */
  readonly compact?: boolean;
  readonly autoFocus?: boolean;
  /** Who has the task when the words name nobody (My tasks: you, so it stays in "Assigned to me"). */
  readonly assignTo?: string;
}

export function QuickAdd({ initial = '', listId = null, onDone, compact = false, autoFocus = false, assignTo }: Readonly<QuickAddProps>) {
  const index = useIndex();
  const lists = useMemo(() => addableLists(index.lists), [index.lists]);
  const [last, setLast] = useSetting<string | undefined>(ADD_LIST_SETTING);
  const [chosen, setChosen] = useState<string | null>(listId);
  const [text, setText] = useState(initial);
  const [keep, setKeep] = useState<readonly string[]>([]);
  const list = lists.find((entry) => entry.id === (chosen ?? last)) ?? lists[0] ?? null;
  const found = useMemo(() => readTask(text, list, keep), [text, list, keep]);
  const empty = !text.trim();
  // A press on Add (a submit button with its own onClick, for its busy and done
  // states) also submits the form, and Enter in the field presses Add: one task.
  const adding = useRef(false);

  const add = async () => {
    if (!list || empty || adding.current) return;
    adding.current = true;
    try {
      const added = await addTask(list, found, text, assignTo);
      setLast(list.id);
      setText('');
      setKeep([]);
      toast({
        message: t('planner.add.done', { list: list.title || t('lists.untitled') }),
        tone: 'success',
        action: { label: t('planner.add.open'), run: () => navigate(lineUrl(added.listId, added.itemId)) },
      });
      onDone?.(added);
    } catch (failure) {
      toast({ message: refusal(failure), tone: 'error' });
      throw failure;
    } finally {
      adding.current = false;
    }
  };
  const keepPart = (part: CapturePart) => setKeep([...keep, partKey(text, part)]);

  if (!index.lists.length && index.status !== 'ready') return null;
  if (!lists.length) return <p class="text-sm text-fg-muted">{t('planner.add.noLists')}</p>;
  return (
    <form
      class="lists-quick-add"
      data-compact={compact ? '' : undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void add().catch(() => undefined);
      }}
    >
      <div class="lists-quick-add-row">
        <TextField label={t('planner.add.label')} hideLabel={compact} placeholder={t('planner.add.placeholder')} value={text} onValue={setText} maxLength={2000} autoFocus={autoFocus} />
        <Select label={t('planner.add.list')} hideLabel={compact} size={compact ? 'sm' : 'md'} value={list?.id ?? ''} options={lists.map((entry) => ({ value: entry.id, label: entry.title || t('lists.untitled') }))} onChange={setChosen} />
        <Button type="submit" variant="primary" icon="plus" size={compact ? 'sm' : 'md'} disabled={empty} onClick={add}>
          {t('planner.add.add')}
        </Button>
      </div>
      {found.parts.length && found.text ? <CaptureChips found={found} onKeep={keepPart} /> : null}
    </form>
  );
}

/** The dialog behind planner.add-task: the words given, a list to pick (or the one given), Add. */
export async function openQuickAdd(text: string, listId: string | null): Promise<boolean> {
  const added = await openDialog<boolean>((slot) => (
    <Dialog open={slot.open} onClose={() => slot.done(false)} onClosed={slot.closed} title={t('planner.add.title')} size="md" variant="sheet">
      <QuickAdd initial={text} listId={listId} autoFocus onDone={(made) => slot.done(made !== null)} />
    </Dialog>
  ));
  return added === true;
}
