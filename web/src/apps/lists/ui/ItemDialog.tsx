// One line's details: notes (references typed in them work as in the line:
// '@' for people, '$$' for lists, and so on; shown as chips when not being
// edited), due time and reminder (checkboxes), the people and groups invited
// to it, its tags and the meetings scheduled from it. Each change is saved as
// it is made.
import { useMemo, useRef, useState } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { Button } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Dialog } from '@kit/dialog';
import { TextArea } from '@kit/field';
import { Picker } from '@kit/picker';
import { RefGuideButton, RefText, useRefInput } from '@kit/ref';
import { findTokens } from '@lib/refs';
import type { PlainDate, PlainTime } from '@lib/time';
import { localTimeZone, toInstant, toISODate, zonedParts } from '@lib/time';
import { t } from '@shell';
import { ms } from '../data/format';
import type { ItemRecord, ItemSend, ListRecord } from '../data/model';
import { changeItems, isSealedList, useListRecord } from '../data/store';
import { plannerOn } from '../data/tasks';
import { Comments } from './Comments';
import { Meetings } from './Meetings';
import { mayEditItem } from './Outline';
import { linePlace } from './outline/place';
import type { PeopleValue } from './PeopleField';
import { PeopleField, peopleParts, peopleValue } from './PeopleField';
import { TaskFields } from './TaskFields';

export interface ItemDialogProps {
  readonly list: ListRecord;
  readonly item: ItemRecord | null;
  readonly items: readonly ItemRecord[];
  readonly me: string;
  readonly onClose: () => void;
}

const zone = localTimeZone();

function parts(iso: string | null): { date: PlainDate | null; time: PlainTime | null } {
  const at = ms(iso);
  if (at === null) return { date: null, time: null };
  const { date, time } = zonedParts(at, zone);
  return { date, time };
}

function stamp(date: PlainDate | null, time: PlainTime | null): string | null {
  if (!date) return null;
  return new Date(toInstant(date, time ?? { hour: 9, minute: 0 }, zone)).toISOString();
}

const labelHit = (name: string): SearchHit => ({ ref: { kind: 'tags.tag', id: name }, title: `#${name}`, icon: 'hash' });

function labelsProvider(known: () => readonly string[]): SearchProvider {
  return {
    id: 'lists.labels',
    section: 'lists',
    label: 'lists.item.tags',
    search: (_query, text, { limit }) => {
      const wanted = text.trim().replace(/^#/, '').toLowerCase();
      return Promise.resolve(
        known()
          .filter((name) => name.toLowerCase().includes(wanted))
          .slice(0, limit)
          .map(labelHit),
      );
    },
  };
}

const sameNames = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((name, at) => name === b[at]);

/** The line's people and groups; only the list's editors change them (each change is saved at once). */
function People({ list, item, me, onSave }: Readonly<{ list: ListRecord; item: ItemRecord; me: string; onSave: (patch: ItemSend) => void }>) {
  // Kept here while the dialog is open: the record catches up once the server has the change.
  const [value, setValue] = useState<PeopleValue>(() => peopleValue(item.members, item.groups, item.except));
  if (!list.canEdit) {
    const names = [...item.members, ...item.groups.map((group) => `@@${group.name}`)];
    if (!names.length) return null;
    return (
      <p class="text-sm">
        {t('lists.item.people')}: {names.join(', ')}
      </p>
    );
  }
  const change = (next: PeopleValue) => {
    const before = peopleParts(value);
    setValue(next);
    const parts = peopleParts(next);
    const patch: { -readonly [K in keyof ItemSend]: ItemSend[K] } = {};
    if (!sameNames(parts.usernames, before.usernames)) patch.members = parts.usernames;
    if (!sameNames(parts.groups, before.groups) || !sameNames(parts.except, before.except)) {
      patch.groups = parts.groups;
      patch.except = parts.except;
    }
    if (Object.keys(patch).length) onSave(patch);
  };
  return <PeopleField label={t('lists.item.people')} hint={t('lists.item.peopleHint')} placeholder={t('lists.people.placeholder')} me={me} skip={[list.organizer]} value={value} onChange={change} />;
}

/** The line's notes: a box with references while editing, the text with chips otherwise. */
function Notes({ list, item, editable, notes, onNotes, onSave }: Readonly<{ list: ListRecord; item: ItemRecord; editable: boolean; notes: string; onNotes: (notes: string) => void; onSave: () => void }>) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState(false);
  const place = useMemo(() => linePlace(list, item.id), [list, item.id]);
  const refs = useRefInput(box, { place, disabled: !editable });
  const chips = !editing && findTokens(notes).length > 0;
  if (chips) {
    return (
      <div class="lists-notes-field">
        <span class="label text-sm">{t('lists.item.notes')}</span>
        <div
          class="lists-ref-text"
          data-editable={editable ? '' : undefined}
          role={editable ? 'button' : undefined}
          tabIndex={editable ? 0 : undefined}
          aria-label={editable ? t('lists.item.editNotes') : undefined}
          onClick={(event) => {
            // A press on a chip opens its peek; anywhere else starts editing.
            if (!editable || (event.target as HTMLElement).closest('[data-ref-chip], .kit-ref-chip')) return;
            setEditing(true);
            requestAnimationFrame(() => box.current?.focus());
          }}
          onKeyDown={(event) => {
            if (!editable || (event.key !== 'Enter' && event.key !== ' ') || event.target !== event.currentTarget) return;
            event.preventDefault();
            setEditing(true);
            requestAnimationFrame(() => box.current?.focus());
          }}
        >
          <RefText text={notes} />
        </div>
      </div>
    );
  }
  return (
    <>
      <TextArea
        ref={box}
        label={t('lists.item.notes')}
        hint={editable ? t('lists.item.notesHint') : undefined}
        value={notes}
        rows={3}
        readOnly={!editable}
        labelAction={editable ? <RefGuideButton onOpen={refs.openGuide} /> : undefined}
        onValue={onNotes}
        onFocus={() => setEditing(true)}
        onBlur={() => {
          // The suggestions, the picker and the signs guide take focus for a while: stay in editing while they're open.
          if (refs.busy) return;
          setEditing(false);
          onSave();
        }}
      />
      {refs.ui}
    </>
  );
}

export function ItemDialog({ list, item, items, me, onClose }: Readonly<ItemDialogProps>) {
  return (
    <Dialog open={item !== null} onClose={onClose} title={t('lists.item.details')} size="md" variant="sheet" footer={<Button onClick={onClose}>{t('lists.done')}</Button>}>
      {item ? <ItemForm key={item.id} list={list} item={item} items={items} me={me} /> : null}
    </Dialog>
  );
}

/** The due day and time: with the Planner, a day without a time is kept as a day (dueDate). */
function dueStamp(date: PlainDate | null, time: PlainTime | null, planner: boolean): ItemSend {
  const dueAt = stamp(date, time);
  if (!planner) return { dueAt };
  return { dueAt, dueDate: date && !time ? toISODate(date) : null };
}

/** When it is due and when to remind (a checkbox line). */
function WhenFields({ list, item, editable, planner, save }: Readonly<{ list: ListRecord; item: ItemRecord; editable: boolean; planner: boolean; save: (patch: ItemSend) => void }>) {
  const due = parts(item.dueAt);
  // With the Planner, a day without a time (dueDate) shows without one.
  const dueTime = planner && item.dueDate ? null : due.time;
  const remind = parts(item.remindAt);
  const clear: ItemSend = planner ? { dueAt: null, remindAt: null, dueDate: null, ...(item.repeat ? { repeat: null } : {}) } : { dueAt: null, remindAt: null };
  let calendar = '';
  if (isSealedList(list.id)) {
    calendar = t('lists.e2ee.calendarNote');
    if (planner) calendar = t(list.hideCalendarTitles ? 'lists.e2ee.calendarHidden' : 'lists.e2ee.calendarTitles');
  }
  return (
    <fieldset class="lists-when" disabled={!editable}>
      <legend class="lists-section-title">{t('lists.item.due')}</legend>
      <div class="lists-schedule-row">
        <DateField label={t('lists.item.dueDate')} value={due.date} onValue={(date) => save(dueStamp(date, dueTime, planner))} size="sm" />
        <TimeField label={t('lists.item.dueTime')} value={dueTime} onValue={(time) => due.date && save(dueStamp(due.date, time, planner))} size="sm" />
        {item.dueAt ? (
          <Button size="sm" variant="ghost" icon="x" onClick={() => save(clear)}>
            {t('lists.clear')}
          </Button>
        ) : null}
      </div>
      <div class="lists-schedule-row">
        <DateField label={t('lists.item.remindDate')} value={remind.date} onValue={(date) => save({ remindAt: stamp(date, remind.time) })} size="sm" />
        <TimeField label={t('lists.item.remindTime')} value={remind.time} onValue={(time) => remind.date && save({ remindAt: stamp(remind.date, time) })} size="sm" />
        {item.remindAt ? (
          <Button size="sm" variant="ghost" icon="bell-off" onClick={() => save({ remindAt: null })}>
            {t('lists.item.noReminder')}
          </Button>
        ) : null}
      </div>
      <p class="text-xs text-fg-muted">{t('lists.item.remindHint')}</p>
      {calendar ? <p class="text-xs text-fg-muted">{calendar}</p> : null}
    </fieldset>
  );
}

function ItemForm({ list, item, items, me }: Readonly<{ list: ListRecord; item: ItemRecord; items: readonly ItemRecord[]; me: string }>) {
  const editable = mayEditItem(list, item, me);
  const planner = plannerOn();
  // The list's title as shown (an end-to-end list's opened), for the words of a comment's alert.
  const shownList = useListRecord(list.id);
  const people = useMemo(() => [...new Set([list.organizer, ...list.participants].filter(Boolean))].map((username) => ({ username, name: '' })), [list.organizer, list.participants]);
  const [notes, setNotes] = useState(item.notes);
  const known = useMemo(() => [...new Set(items.flatMap((entry) => entry.labels))].sort((a, b) => a.localeCompare(b)), [items]);
  // Arrays kept across renders: a new one restarts the Picker's search.
  const labels = useMemo(() => [labelsProvider(() => known)], [known]);

  const save = (patch: ItemSend) => {
    if (!editable) return;
    changeItems(list.id, { update: { [item.id]: patch }, label: t('lists.change.details') });
  };

  return (
    <div class="lists-details">
      <p class="lists-details-text">{item.text ? <RefText text={item.text} /> : t('lists.item.empty')}</p>
      {!editable ? <p class="text-sm text-fg-muted">{t('lists.item.readOnly')}</p> : null}
      <Notes
        list={list}
        item={item}
        editable={editable}
        notes={notes}
        onNotes={setNotes}
        onSave={() => {
          if (notes !== item.notes) save({ notes });
        }}
      />
      {item.kind === 'checkbox' ? <WhenFields list={list} item={item} editable={editable} planner={planner} save={save} /> : null}
      {planner && item.kind === 'checkbox' ? <TaskFields list={list} item={item} items={items} me={me} people={people} onSave={save} /> : null}
      <People list={list} item={item} me={me} onSave={save} />
      {list.canEdit ? (
        <Picker
          label={t('lists.item.tags')}
          hint={t('lists.item.tagsHint')}
          placeholder={t('lists.item.tagsPlaceholder')}
          providers={labels}
          multiple
          minChars={0}
          value={item.labels.map(labelHit)}
          freeEntry={(text) => {
            const name = text.trim().replace(/^#/, '').slice(0, 64);
            return name && !/\s/.test(name) ? labelHit(name) : null;
          }}
          onChange={(value) => save({ labels: value.map((hit) => hit.ref.id) })}
        />
      ) : null}
      <Meetings scope={{ kind: 'list', id: list.id, itemId: item.id }} canSchedule={editable} title={item.text} />
      {planner ? <Comments list={list} item={item} me={me} listTitle={shownList?.title ?? list.title} /> : null}
      <p class="text-xs text-fg-muted">
        {item.createdAt ? t('lists.item.created', { when: new Date(item.createdAt).toLocaleString() }) : ''}
        {item.updatedAt ? ` · ${t('lists.item.updated', { when: new Date(item.updatedAt).toLocaleString() })}` : ''}
      </p>
    </div>
  );
}
