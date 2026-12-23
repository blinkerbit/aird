// My tasks: every task you have, from every list, by day. Overdue first,
// then today and the coming days (always there, so a task can be dragged onto
// one), later days, and no date. Whose tasks (assigned to you, created by you,
// all you can see), filters by list, tag and priority, and filters saved by
// name. A task ticks, moves to another day (drag, or its menu), and can be
// taken or dropped here; a press opens it in its list. The add box at the
// bottom reads the words as they are typed ("call vendor fri 5pm @ben").
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { AvatarStack } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { promptDialog } from '@kit/dialog';
import { Check, Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import type { MenuEntry } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { Tabs } from '@kit/tabs';
import { toast } from '@kit/toast';
import { getFilters, putFilters } from '@shell/parts/planner';
import { nextDueText, rolledOn } from '@lib/planner/next';
import type { SavedFilter, TaskItem, TaskPriority, TaskScope } from '@lib/planner/types';
import type { PlainDate } from '@lib/time';
import { addDays, daysBetween, formatDate, formatLocale, formatTime, localTimeZone, todayIn, zonedParts } from '@lib/time';
import { navigate, t, useSetting } from '@shell';
import { QuickAdd } from '../lists-bridge';
import type { GroupKey, MyTask, TaskFilter, TaskGroup } from '../data/group';
import { filterTasks, groupTasks, isFiltered, moveTo, NO_FILTER } from '../data/group';
import { changeRefusal, tasksChanged, useMyTasks } from '../data/tasks';
import { BackToRail } from './Back';

const SCOPES: readonly TaskScope[] = ['assigned', 'created', 'all'];
const PRIORITIES: readonly TaskPriority[] = ['urgent', 'high', 'normal', 'low', 'none'];
const DRAG_TYPE = 'application/x-aird-task';
export const SCOPE_SETTING = 'planner.scope';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function groupLabel(group: TaskGroup, today: PlainDate, locale: string): string {
  if (group.key === 'overdue') return t('planner.tasks.group.overdue');
  if (group.key === 'none' || !group.day) return t('planner.tasks.group.none');
  const step = daysBetween(today, group.day);
  if (step === 0) return t('planner.tasks.group.today');
  if (step === 1) return t('planner.tasks.group.tomorrow');
  return formatDate(group.day, { weekday: 'long', day: 'numeric', month: 'short' }, locale);
}

/** What a tick did: done, open again, or (a repeating task) done and on to its next date. */
export function tickWords(done: boolean, saved: TaskItem, zone: string, locale: string): string {
  if (rolledOn(done, saved)) return t('planner.tasks.next', { when: nextDueText(saved, zone, locale) });
  return t(done ? 'planner.tasks.done' : 'planner.tasks.reopened');
}

function dueText(task: MyTask, zone: string, locale: string): string {
  if (!task.dueAt || task.dueDate) return '';
  const at = Date.parse(task.dueAt);
  return Number.isFinite(at) ? formatTime(zonedParts(at, zone).time, locale) : '';
}

interface RowProps {
  readonly task: MyTask;
  readonly me: string;
  readonly busy: boolean;
  readonly zone: string;
  readonly locale: string;
  readonly today: PlainDate;
  readonly onTick: (task: MyTask) => void;
  readonly onMove: (task: MyTask, day: PlainDate | null) => void;
  readonly onTake: (task: MyTask, take: boolean) => void;
  readonly onDrag: (id: string | null) => void;
}

/** Its due time, priority, repeat, what it waits on, its tags and its list. */
function TaskMeta({ task, zone, locale }: Readonly<{ task: MyTask; zone: string; locale: string }>) {
  const time = dueText(task, zone, locale);
  const flagged = task.priority === 'urgent' || task.priority === 'high';
  return (
    <span class="planner-task-meta">
      {time ? (
        <span class="planner-task-time">
          <Icon name="clock" size={12} />
          {time}
        </span>
      ) : null}
      {flagged ? (
        <span class="planner-task-flag" data-priority={task.priority}>
          <Icon name="flag" size={12} />
          {t(`planner.priority.${task.priority}`)}
        </span>
      ) : null}
      {task.repeat ? <Icon name="refresh" size={12} label={t('planner.tasks.repeats')} /> : null}
      {task.blockedBy.length ? <Icon name="link" size={12} label={t('planner.tasks.waits')} /> : null}
      {task.labels.map((label) => (
        <span key={label} class="planner-task-tag">
          #{label}
        </span>
      ))}
      <span class="planner-task-list">{t('planner.tasks.inList', { list: task.list?.title || t('lists.untitled') })}</span>
    </span>
  );
}

interface MenuInput {
  readonly mine: boolean;
  readonly mayTake: boolean;
  readonly today: PlainDate;
  readonly onMove: RowProps['onMove'];
  readonly onTake: RowProps['onTake'];
}

/** A task's menu: move it to another day (the keyboard's way to do what dragging does), take or drop it. */
export function menuOf(task: MyTask, { mine, mayTake, today, onMove, onTake }: MenuInput): MenuEntry[] {
  const moves: MenuEntry[] = [
    { id: 'today', label: t('planner.tasks.move.today'), icon: 'calendar', run: () => onMove(task, today) },
    { id: 'tomorrow', label: t('planner.tasks.move.tomorrow'), icon: 'calendar', run: () => onMove(task, addDays(today, 1)) },
    { id: 'week', label: t('planner.tasks.move.nextWeek'), icon: 'calendar-days', run: () => onMove(task, addDays(today, 7)) },
    { id: 'none', label: t('planner.tasks.move.none'), icon: 'x', run: () => onMove(task, null) },
  ];
  if (!mayTake) return moves;
  const who: MenuEntry = mine ? { id: 'drop', label: t('planner.tasks.drop'), icon: 'user-minus', run: () => onTake(task, false) } : { id: 'take', label: t('planner.tasks.take'), icon: 'user-plus', run: () => onTake(task, true) };
  return [...moves, { kind: 'separator' }, who];
}

function TaskRow({ task, me, busy, zone, locale, today, onTick, onMove, onTake, onDrag }: Readonly<RowProps>) {
  const text = task.text || t('lists.item.empty');
  const mine = task.assignees.some((person) => same(person.user, me));
  const role = task.list?.role ?? 'editor';
  const mayTake = role !== 'viewer';
  const mayChange = role === 'owner' || role === 'editor' || mine;
  const myPart = task.allMustFinish ? task.assignees.find((person) => same(person.user, me)) : undefined;
  const checked = myPart ? myPart.doneAt !== null || task.done : task.done;
  const people = task.assignees.map((person) => ({ username: person.user, name: person.user }));
  const open = () => navigate(`/planner?list=${encodeURIComponent(task.listId)}&note=${encodeURIComponent(task.id)}`);
  const moves = menuOf(task, { mine, mayTake, today, onMove, onTake });
  return (
    <li
      class="planner-task"
      data-done={task.done ? '' : undefined}
      data-busy={busy ? '' : undefined}
      data-priority={task.priority}
      draggable={mayChange}
      onDragStart={(event) => {
        event.dataTransfer?.setData(DRAG_TYPE, task.id);
        event.dataTransfer?.setData('text/plain', text);
        onDrag(task.id);
      }}
      onDragEnd={() => onDrag(null)}
    >
      <input type="checkbox" class="checkbox checkbox-sm checkbox-primary" checked={checked} disabled={busy || !(mayChange || role === 'commenter')} aria-label={t(checked ? 'planner.tasks.untick' : 'planner.tasks.tick', { text })} onChange={() => onTick(task)} />
      <button type="button" class="planner-task-main" aria-label={t('planner.tasks.open', { text })} onClick={open}>
        <span class="planner-task-text">{text}</span>
        <TaskMeta task={task} zone={zone} locale={locale} />
      </button>
      {people.length ? <AvatarStack people={people} size={20} max={3} /> : null}
      {!task.assignees.length && mayTake && !task.done ? (
        <Button size="xs" variant="ghost" icon="user-plus" onClick={() => onTake(task, true)}>
          {t('planner.tasks.take')}
        </Button>
      ) : null}
      {mayChange ? <MenuButton entries={moves} label={t('planner.tasks.move', { text })} icon="more" variant="ghost" size="xs" /> : null}
    </li>
  );
}

interface GroupProps {
  readonly group: TaskGroup;
  readonly label: string;
  readonly dragging: string | null;
  readonly onDropTask: (id: string, key: GroupKey, day: PlainDate | null) => void;
  /** Today shows even when empty. */
  readonly always: boolean;
  readonly children: ComponentChildren;
}

function Group({ group, label, dragging, onDropTask, always, children }: Readonly<GroupProps>) {
  const [over, setOver] = useState(false);
  const accepts = group.key !== 'overdue';
  // An empty coming day (or No date) shows only while a task is being dragged: somewhere to drop it.
  if (!group.tasks.length && !dragging && !always) return null;
  return (
    <section
      class="planner-group"
      data-key={group.key}
      data-over={over ? '' : undefined}
      aria-label={label}
      onDragOver={(event) => {
        if (!accepts || !dragging) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        const id = event.dataTransfer?.getData(DRAG_TYPE) || dragging;
        if (accepts && id) onDropTask(id, group.key, group.day);
      }}
    >
      <h3 class="planner-group-head">
        <span>{label}</span>
        <span class="planner-group-count">{t('planner.tasks.group.count', { count: group.tasks.length })}</span>
      </h3>
      {group.tasks.length ? <ul class="planner-tasks">{children}</ul> : <p class="planner-drop-here">{t('planner.tasks.dropHere')}</p>}
    </section>
  );
}

function Filters({ tasks, filter, onFilter, saved, onSaved }: Readonly<{ tasks: readonly MyTask[]; filter: TaskFilter; onFilter: (filter: TaskFilter) => void; saved: readonly SavedFilter[]; onSaved: (filters: readonly SavedFilter[]) => void }>) {
  const lists = useMemo(() => {
    const seen = new Map<string, string>();
    for (const task of tasks) if (!seen.has(task.listId)) seen.set(task.listId, task.list?.title || t('lists.untitled'));
    return [...seen].sort((a, b) => a[1].localeCompare(b[1]));
  }, [tasks]);
  const labels = useMemo(() => [...new Set(tasks.flatMap((task) => task.labels))].sort((a, b) => a.localeCompare(b)), [tasks]);
  const save = async () => {
    const name = await promptDialog({ title: t('planner.tasks.saved.title'), label: t('planner.tasks.saved.name') });
    if (!name?.trim()) return;
    const next = [...saved, { id: `f${Date.now().toString(36)}`, name: name.trim().slice(0, 80), query: { labels: filter.labels, priority: filter.priority, listIds: filter.listIds } }].slice(-50);
    try {
      await putFilters(next);
      onSaved(next);
      toast({ message: t('planner.tasks.saved.done'), tone: 'success' });
    } catch {
      toast({ message: t('planner.tasks.saved.failed'), tone: 'error' });
    }
  };
  const remove = async (entry: SavedFilter) => {
    const next = saved.filter((other) => other.id !== entry.id);
    try {
      await putFilters(next);
      onSaved(next);
      toast({ message: t('planner.tasks.saved.removed') });
    } catch {
      toast({ message: t('planner.tasks.saved.failed'), tone: 'error' });
    }
  };
  return (
    <div class="planner-filters" role="group" aria-label={t('planner.tasks.filters')}>
      <Select
        label={t('planner.tasks.filter.list')}
        hideLabel
        size="sm"
        value={filter.listIds[0] ?? ''}
        options={[{ value: '', label: t('planner.tasks.filter.anyList') }, ...lists.map(([id, title]) => ({ value: id, label: title }))]}
        onChange={(id) => onFilter({ ...filter, listIds: id ? [id] : [] })}
      />
      {labels.length ? (
        <Select
          label={t('planner.tasks.filter.tag')}
          hideLabel
          size="sm"
          value={filter.labels[0] ?? ''}
          options={[{ value: '', label: t('planner.tasks.filter.anyTag') }, ...labels.map((label) => ({ value: label, label: `#${label}` }))]}
          onChange={(label) => onFilter({ ...filter, labels: label ? [label] : [] })}
        />
      ) : null}
      <Select
        label={t('planner.tasks.filter.priority')}
        hideLabel
        size="sm"
        value={filter.priority[0] ?? ''}
        options={[{ value: '', label: t('planner.tasks.filter.anyPriority') }, ...PRIORITIES.map((priority) => ({ value: priority, label: t(`planner.priority.${priority}`) }))]}
        onChange={(priority) => onFilter({ ...filter, priority: priority ? [priority] : [] })}
      />
      {isFiltered(filter) ? (
        <>
          <Button size="sm" variant="ghost" icon="x" onClick={() => onFilter(NO_FILTER)}>
            {t('planner.tasks.filter.clear')}
          </Button>
          <Button size="sm" variant="secondary" icon="star" onClick={save}>
            {t('planner.tasks.saved.save')}
          </Button>
        </>
      ) : null}
      {saved.length ? (
        <div class="planner-saved" role="group" aria-label={t('planner.tasks.saved')}>
          {saved.map((entry) => (
            <Chip
              key={entry.id}
              label={entry.name}
              size="sm"
              icon="filter"
              onClick={() => onFilter({ listIds: entry.query.listIds ?? [], labels: entry.query.labels ?? [], priority: entry.query.priority ?? [] })}
              onRemove={() => void remove(entry)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function MyTasks({ me }: Readonly<{ me: string }>) {
  const zone = localTimeZone();
  const locale = formatLocale();
  const [scopeSetting, setScope] = useSetting<TaskScope | undefined>(SCOPE_SETTING);
  const scope = scopeSetting && SCOPES.includes(scopeSetting) ? scopeSetting : 'assigned';
  const [showDone, setShowDone] = useState(false);
  const [filter, setFilter] = useState<TaskFilter>(NO_FILTER);
  const [saved, setSaved] = useState<readonly SavedFilter[]>([]);
  const [dragging, setDragging] = useState<string | null>(null);
  const state = useMyTasks(scope, showDone, me);
  const today = todayIn(zone);
  useEffect(() => {
    getFilters().then(setSaved, () => undefined);
  }, []);

  const shown = useMemo(() => filterTasks(state.tasks, filter), [state.tasks, filter]);
  const groups = useMemo(() => groupTasks(shown, today, zone), [shown, today.year, today.month, today.day, zone]);

  const report = (error: unknown) => toast({ message: changeRefusal(error), tone: 'error' });
  const tick = (task: MyTask) => {
    const myPart = task.allMustFinish ? task.assignees.find((person) => same(person.user, me)) : undefined;
    if (myPart) {
      const finished = myPart.doneAt === null;
      const assignees = task.assignees.map((person) => (person === myPart ? { ...person, doneAt: finished ? new Date().toISOString() : null } : person));
      state.change(task, { finish: finished }, { assignees, done: assignees.every((person) => person.doneAt !== null) }).then(() => toast({ message: t(finished ? 'planner.tasks.done' : 'planner.tasks.reopened') }), report);
      return;
    }
    const done = !task.done;
    state.change(task, { done }, { done, status: done ? 'done' : 'todo' }).then((saved) => toast({ message: tickWords(done, saved, zone, locale) }), report);
  };
  const move = (task: MyTask, day: PlainDate | null) => {
    const change = moveTo(task, day, zone);
    const before = { dueAt: task.dueAt, dueDate: task.dueDate };
    state.change(task, change, change).then(
      () =>
        toast({
          message: t('planner.tasks.moved', { when: day ? formatDate(day, { weekday: 'short', day: 'numeric', month: 'short' }, locale) : t('planner.tasks.group.none') }),
          undo: () => void state.change({ ...task, ...change }, before, before).catch(report),
        }),
      report,
    );
  };
  const take = (task: MyTask, mine: boolean) => {
    const assignees = mine ? [...task.assignees, { user: me, doneAt: null }] : task.assignees.filter((person) => !same(person.user, me));
    state.change(task, mine ? { take: true } : { drop: true }, { assignees }).then(() => toast({ message: t(mine ? 'planner.tasks.taken' : 'planner.tasks.dropped') }), report);
  };
  const dropOn = (id: string, _key: GroupKey, day: PlainDate | null) => {
    setDragging(null);
    const task = state.tasks.find((entry) => entry.id === id);
    if (task) move(task, day);
  };

  return (
    <section class="planner-mytasks" aria-labelledby="planner-mytasks-title">
      <header class="planner-mytasks-head">
        <BackToRail />
        <h2 id="planner-mytasks-title" class="planner-pane-title">
          {t('planner.tasks.title')}
        </h2>
        <Tabs idBase="planner-scope" items={SCOPES.map((entry) => ({ id: entry, label: t(`planner.tasks.scope.${entry}`) }))} value={scope} onChange={(id) => setScope(id as TaskScope)} label={t('planner.tasks.scope')} variant="pill" size="sm" />
        <Check label={t('planner.tasks.showDone')} checked={showDone} onChange={setShowDone} variant="switch" size="sm" />
        <IconButton icon="refresh" label={t('planner.tasks.refresh')} size="sm" variant="ghost" onClick={state.reload} />
      </header>
      <Filters tasks={state.tasks} filter={filter} onFilter={setFilter} saved={saved} onSaved={setSaved} />
      {state.status === 'loading' && !state.tasks.length ? <Skeleton lines={6} /> : null}
      {state.status === 'error' && !state.tasks.length ? <ErrorState title={t('planner.tasks.loadFailed')} onRetry={state.reload} /> : null}
      {state.status === 'ready' && !state.tasks.length ? <EmptyState icon="list-checks" title={t('planner.tasks.empty.title')} body={t('planner.tasks.empty.body')} /> : null}
      {state.status === 'ready' && state.tasks.length > 0 && !shown.length ? <p class="planner-quiet">{t('planner.tasks.filteredEmpty')}</p> : null}
      {shown.length ? (
        <div class="planner-groups" data-dragging={dragging ? '' : undefined}>
          <p class="sr-only">{t('planner.tasks.dragHint')}</p>
          {groups.map((group) => {
            const label = groupLabel(group, today, locale);
            return (
              <Group key={group.key} group={group} label={label} dragging={dragging} onDropTask={dropOn} always={group.day !== null && daysBetween(today, group.day) === 0}>
                {group.tasks.map((task) => (
                  <TaskRow key={task.id} task={task} me={me} busy={state.busy.has(task.id)} zone={zone} locale={locale} today={today} onTick={tick} onMove={move} onTake={take} onDrag={setDragging} />
                ))}
              </Group>
            );
          })}
        </div>
      ) : null}
      <div class="planner-add">
        <QuickAdd compact assignTo={me || undefined} onDone={() => (tasksChanged.value += 1)} />
      </div>
    </section>
  );
}
