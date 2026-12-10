// One line's details: notes, due time and reminder (checkboxes), the people
// invited to it, its tags and the meetings scheduled from it. Each change is
// saved as it is made.
import { useMemo, useState } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { Button } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Dialog } from '@kit/dialog';
import { TextArea } from '@kit/field';
import { Picker } from '@kit/picker';
import type { PlainDate, PlainTime } from '@lib/time';
import { localTimeZone, toInstant, zonedParts } from '@lib/time';
import { t } from '@shell';
import { ms } from '../data/format';
import type { ItemPatch, ItemRecord, ListRecord } from '../data/model';
import { accountsProvider, personHit } from '../data/people';
import { changeItems } from '../data/store';
import { Meetings } from './Meetings';
import { mayEditItem } from './Outline';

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

function People({ list, item, providers, onChange }: Readonly<{ list: ListRecord; item: ItemRecord; providers: readonly SearchProvider[]; onChange: (members: string[]) => void }>) {
  if (!list.canEdit) {
    if (!item.members.length) return null;
    return (
      <p class="text-sm">
        {t('lists.item.people')}: {item.members.join(', ')}
      </p>
    );
  }
  return (
    <Picker
      label={t('lists.item.people')}
      hint={t('lists.item.peopleHint')}
      placeholder={t('lists.people.placeholder')}
      providers={providers}
      multiple
      minChars={2}
      value={item.members.map((name) => personHit(name))}
      onChange={(value) => onChange(value.map((hit) => hit.ref.id))}
    />
  );
}

export function ItemDialog({ list, item, items, me, onClose }: Readonly<ItemDialogProps>) {
  return (
    <Dialog open={item !== null} onClose={onClose} title={t('lists.item.details')} size="md" variant="sheet" footer={<Button onClick={onClose}>{t('lists.done')}</Button>}>
      {item ? <ItemForm key={item.id} list={list} item={item} items={items} me={me} /> : null}
    </Dialog>
  );
}

function ItemForm({ list, item, items, me }: Readonly<{ list: ListRecord; item: ItemRecord; items: readonly ItemRecord[]; me: string }>) {
  const editable = mayEditItem(list, item, me);
  const [notes, setNotes] = useState(item.notes);
  const due = parts(item.dueAt);
  const remind = parts(item.remindAt);
  const known = useMemo(() => [...new Set(items.flatMap((entry) => entry.labels))].sort((a, b) => a.localeCompare(b)), [items]);
  // Arrays kept across renders: a new one restarts the Picker's search.
  const people = useMemo(() => [accountsProvider(() => item.members)], [item.members]);
  const labels = useMemo(() => [labelsProvider(() => known)], [known]);

  const save = (patch: ItemPatch) => {
    if (!editable) return;
    changeItems(list.id, { update: { [item.id]: patch }, label: t('lists.change.details') });
  };

  return (
    <div class="lists-details">
      <p class="lists-details-text">{item.text || t('lists.item.empty')}</p>
      {!editable ? <p class="text-sm text-fg-muted">{t('lists.item.readOnly')}</p> : null}
      <TextArea
        label={t('lists.item.notes')}
        value={notes}
        rows={3}
        readOnly={!editable}
        onValue={setNotes}
        onBlur={() => {
          if (notes !== item.notes) save({ notes });
        }}
      />
      {item.kind === 'checkbox' ? (
        <fieldset class="lists-when" disabled={!editable}>
          <legend class="lists-section-title">{t('lists.item.due')}</legend>
          <div class="lists-schedule-row">
            <DateField label={t('lists.item.dueDate')} value={due.date} onValue={(date) => save({ dueAt: stamp(date, due.time) })} size="sm" />
            <TimeField label={t('lists.item.dueTime')} value={due.time} onValue={(time) => due.date && save({ dueAt: stamp(due.date, time) })} size="sm" />
            {item.dueAt ? (
              <Button size="sm" variant="ghost" icon="x" onClick={() => save({ dueAt: null, remindAt: null })}>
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
        </fieldset>
      ) : null}
      <People list={list} item={item} providers={people} onChange={(members) => save({ members })} />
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
      <p class="text-xs text-fg-muted">
        {item.createdAt ? t('lists.item.created', { when: new Date(item.createdAt).toLocaleString() }) : ''}
        {item.updatedAt ? ` · ${t('lists.item.updated', { when: new Date(item.updatedAt).toLocaleString() })}` : ''}
      </p>
    </div>
  );
}
