// Planner: a task's own fields in its details. Status and priority, the start
// day, the repeat, who has it (with Take it / Drop it), "everyone must finish"
// with "2 of 3" and your own part, and the lines it waits on. Each change is
// saved as it is made, and shows at once.
import { useMemo } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { AvatarStack } from '@kit/avatar';
import { Button } from '@kit/button';
import { DateField } from '@kit/datetime';
import { Check, Select } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { Picker } from '@kit/picker';
import { describeRule, repeatChoices } from '@lib/planner/repeat';
import type { TaskPriority, TaskStatus } from '@lib/planner/types';
import type { PlainDate } from '@lib/time';
import { formatLocale, fromISODate, localTimeZone, toInstant, toISODate, zonedParts } from '@lib/time';
import { t } from '@shell';
import { ms } from '../data/format';
import { personHit } from '../data/people';
import type { ItemRecord, ItemSend, ListRecord } from '../data/model';
import { PRIORITIES, STATUSES } from '../data/model';
import { blockersOf, dropTask, finishedOf, finishPart, isAssigned, mayTake, mayTick, setAssignees, setPriority, setStatus, takeTask } from '../data/tasks';

const zone = localTimeZone();

function dayOf(iso: string | null): PlainDate | null {
  const at = ms(iso);
  return at === null ? null : zonedParts(at, zone).date;
}

const lineHit = (item: ItemRecord): SearchHit => ({ ref: { kind: 'lists.item', id: item.id, accountId: item.listId }, title: item.text || t('lists.item.empty'), icon: 'list-checks' });

function provider(id: string, label: 'lists.task.assignees' | 'lists.task.blockedBy', hits: () => readonly SearchHit[]): SearchProvider {
  return {
    id,
    section: 'lists',
    label,
    search: (_query, text, { limit }) => {
      const wanted = text.trim().toLowerCase();
      return Promise.resolve(
        hits()
          .filter((hit) => hit.title.toLowerCase().includes(wanted) || hit.ref.id.toLowerCase().includes(wanted))
          .slice(0, limit),
      );
    },
  };
}

export interface TaskFieldsProps {
  readonly list: ListRecord;
  readonly item: ItemRecord;
  readonly items: readonly ItemRecord[];
  readonly me: string;
  /** Everyone who may have the task: username and name. */
  readonly people: readonly { readonly username: string; readonly name: string }[];
  readonly onSave: (patch: ItemSend) => void;
}

/** Repeat: a choice to pick (a repeat needs a due day, so one is set), or what it is. */
function RepeatField({ item, editable, options, onSave }: Readonly<{ item: ItemRecord; editable: boolean; options: readonly ChoiceOption<string>[]; onSave: (patch: ItemSend) => void }>) {
  if (!editable) return item.repeat ? <p class="text-sm">{describeRule(item.repeat, formatLocale())}</p> : null;
  return (
    <Select
      label={t('lists.task.repeat')}
      size="sm"
      options={options}
      value={item.repeat ?? ''}
      hint={item.dueAt ? undefined : t('lists.task.repeatNeedsDue')}
      onChange={(rule) => {
        if (rule && !item.dueAt) {
          // A repeat needs a due day: its first one, today's if it falls today.
          const today = zonedParts(Date.now(), zone).date;
          onSave({ repeat: rule, dueAt: new Date(toInstant(today, { hour: 9, minute: 0 }, zone)).toISOString(), dueDate: toISODate(today) });
          return;
        }
        onSave({ repeat: rule || null });
      }}
    />
  );
}

/** "From" and "Repeat": need the right to edit the task. */
function Dates({ item, editable, onSave }: Readonly<{ item: ItemRecord; editable: boolean; onSave: (patch: ItemSend) => void }>) {
  const due = item.dueDate ? fromISODate(item.dueDate) : dayOf(item.dueAt);
  const start = dayOf(item.startAt);
  const choices = useMemo(() => repeatChoices(due), [due?.year, due?.month, due?.day]);
  const options: ChoiceOption<string>[] = [{ value: '', label: t('planner.repeat.none') }, ...choices.map((choice) => ({ value: choice.rule, label: choice.label }))];
  if (item.repeat && !choices.some((choice) => choice.rule === item.repeat)) options.push({ value: item.repeat, label: describeRule(item.repeat, formatLocale()) });
  return (
    <div class="lists-schedule-row">
      <DateField label={t('lists.task.start')} value={start} onValue={(date) => editable && onSave({ startAt: date ? new Date(toInstant(date, { hour: 0, minute: 0 }, zone)).toISOString() : null })} size="sm" />
      <RepeatField item={item} editable={editable} options={options} onSave={onSave} />
    </div>
  );
}

/** Take it or Drop it, and Finish my part when everyone must finish. */
function WhoActions({ list, item, me }: Readonly<{ list: ListRecord; item: ItemRecord; me: string }>) {
  const mine = isAssigned(item, me);
  const myPart = item.allMustFinish ? item.assignees.find((person) => person.user.toLowerCase() === me.toLowerCase()) : undefined;
  const canTake = mayTake(list, item, me);
  let take = null;
  if (canTake) {
    take = mine ? (
      <Button size="sm" variant="ghost" icon="user-minus" onClick={() => dropTask(list, item, me)}>
        {t('lists.task.drop')}
      </Button>
    ) : (
      <Button size="sm" variant="soft" icon="user-plus" onClick={() => takeTask(list, item, me)}>
        {t('lists.task.take')}
      </Button>
    );
  }
  const done = Boolean(myPart?.doneAt);
  return (
    <div class="lists-task-actions">
      {take}
      {myPart ? (
        <Button size="sm" variant={done ? 'ghost' : 'primary'} icon={done ? 'x' : 'check'} onClick={() => finishPart(list, item, me, !done)}>
          {done ? t('lists.task.unfinishMine') : t('lists.task.finishMine')}
        </Button>
      ) : null}
    </div>
  );
}

function Who({ list, item, items: _items, me, people, onSave }: Readonly<TaskFieldsProps>) {
  const hits = useMemo(() => people.map((person) => personHit(person.username, person.name)), [people]);
  const providers = useMemo(() => [provider('lists.assignees', 'lists.task.assignees', () => hits)], [hits]);
  const value = item.assignees.map((person) => hits.find((hit) => hit.ref.id.toLowerCase() === person.user.toLowerCase()) ?? personHit(person.user, ''));
  const finished = finishedOf(item);
  return (
    <div class="lists-task-who">
      {list.canEdit ? (
        <Picker
          label={t('lists.task.assignees')}
          placeholder={t('lists.task.assigneesPlaceholder')}
          providers={providers}
          multiple
          minChars={0}
          value={value}
          onChange={(next) => setAssignees(list, item, next.map((hit) => hit.ref.id))}
        />
      ) : (
        <div class="lists-task-people">
          <span class="label text-sm">{t('lists.task.assignees')}</span>
          {item.assignees.length ? (
            <AvatarStack people={value.map((hit) => ({ username: hit.ref.id, name: hit.title }))} size={24} max={6} />
          ) : (
            <span class="text-sm text-fg-muted">{t('lists.task.nobody')}</span>
          )}
        </div>
      )}
      <WhoActions list={list} item={item} me={me} />
      {list.canEdit ? <Check variant="switch" size="sm" label={t('lists.task.allMustFinish')} description={t('lists.task.allMustFinishHint')} checked={item.allMustFinish} onChange={(on) => onSave({ allMustFinish: on })} /> : null}
      {finished ? <p class="text-sm">{t('lists.task.finishedTitle', finished)}</p> : null}
    </div>
  );
}

function WaitsOn({ list, item, items, onSave }: Readonly<TaskFieldsProps>) {
  const others = useMemo(() => items.filter((entry) => entry.kind === 'checkbox' && entry.id !== item.id), [items, item.id]);
  const providers = useMemo(() => [provider('lists.blockers', 'lists.task.blockedBy', () => others.map(lineHit))], [others]);
  const value = item.blockedBy.flatMap((id) => {
    const found = items.find((entry) => entry.id === id);
    return found ? [lineHit(found)] : [];
  });
  const open = blockersOf(items, item);
  if (!list.canEdit) {
    if (!value.length) return null;
    return (
      <p class="text-sm">
        {t('lists.task.blockedBy')}: {value.map((hit) => hit.title).join(', ')}
      </p>
    );
  }
  return (
    <>
      <Picker label={t('lists.task.blockedBy')} hint={t('lists.task.blockedByHint')} placeholder={t('lists.task.blockedByPlaceholder')} providers={providers} multiple minChars={0} value={value} onChange={(next) => onSave({ blockedBy: next.map((hit) => hit.ref.id) })} />
      {item.blockedBy.length && !open.length ? <p class="text-xs text-fg-muted">{t('lists.task.blockersDone')}</p> : null}
    </>
  );
}

export function TaskFields(props: Readonly<TaskFieldsProps>) {
  const { list, item, me, onSave } = props;
  const editable = list.canEdit || item.members.some((name) => name.toLowerCase() === me.toLowerCase());
  const tick = mayTick(list, item, me);
  const statuses: ChoiceOption<TaskStatus>[] = STATUSES.map((status) => ({ value: status, label: t(`lists.task.status.${status}`) }));
  const priorities: ChoiceOption<TaskPriority>[] = PRIORITIES.map((priority) => ({ value: priority, label: t(`planner.priority.${priority}`) }));
  return (
    <fieldset class="lists-when lists-task-fields">
      <legend class="lists-section-title">{t('lists.task.title')}</legend>
      <div class="lists-schedule-row">
        {tick ? <Select label={t('lists.task.status')} size="sm" options={statuses} value={item.status} onChange={(status) => setStatus(list, item, status)} /> : <p class="text-sm">{t(`lists.task.status.${item.status}`)}</p>}
        {editable ? <Select label={t('lists.task.priority')} size="sm" options={priorities} value={item.priority} onChange={(priority) => setPriority(list, item, priority)} /> : null}
      </div>
      <Dates item={item} editable={editable} onSave={onSave} />
      <Who {...props} />
      <WaitsOn {...props} />
    </fieldset>
  );
}
