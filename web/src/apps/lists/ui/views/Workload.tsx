// Planner: who has how much. One row per person with open tasks (and one for
// tasks nobody has), one column per week from this one (earlier ones count as
// overdue, later as later, and tasks without a day on their own). A cell
// says how many, and opens the first of them; its title names them all.
import { useMemo } from 'preact/hooks';
import type { PlainDate } from '@lib/time';
import { addDays, compareDates, daysBetween, formatDate, formatLocale, fromISODate, localTimeZone, startOfWeek, weekStartFor, zonedParts } from '@lib/time';
import { t } from '@shell';
import { ms } from '../../data/format';
import type { ItemRecord } from '../../data/model';
import type { ViewProps } from './Board';
import { tasksOf } from './Board';

export const WEEKS = 6;
/** Columns: overdue (before this week), WEEKS weeks, later, no day. */
export type Column = 'overdue' | number | 'later' | 'none';
export const NOBODY = '';

export interface Workload {
  readonly people: readonly string[];
  readonly columns: readonly Column[];
  /** Tasks by person, then column. */
  readonly cells: ReadonlyMap<string, ReadonlyMap<Column, readonly ItemRecord[]>>;
}

function dueDay(item: ItemRecord, zone: string): PlainDate | null {
  if (item.dueDate) return fromISODate(item.dueDate);
  const at = ms(item.dueAt);
  return at === null ? null : zonedParts(at, zone).date;
}

/** Which column a due day goes in: overdue, a week from this one, later, or no date. */
function columnOf(day: PlainDate | null, today: PlainDate, monday: PlainDate): Column {
  let column: Column = 'none';
  if (day && compareDates(day, today) < 0) column = 'overdue';
  else if (day) {
    const week = Math.floor(daysBetween(monday, day) / 7);
    column = week < WEEKS ? week : 'later';
  }
  return column;
}

/** People by name, with nobody last. */
function byName(a: string, b: string): number {
  if (a === NOBODY) return b === NOBODY ? 0 : 1;
  if (b === NOBODY) return -1;
  return a.localeCompare(b);
}

/** Open tasks per person per week. */
export function workloadOf(items: readonly ItemRecord[], today: PlainDate, weekStart: number, zone = localTimeZone()): Workload {
  const monday = startOfWeek(today, weekStart);
  const columns: Column[] = ['overdue', ...Array.from({ length: WEEKS }, (_, index) => index), 'later', 'none'];
  const cells = new Map<string, Map<Column, ItemRecord[]>>();
  const put = (person: string, column: Column, item: ItemRecord) => {
    const row = cells.get(person) ?? new Map<Column, ItemRecord[]>();
    row.set(column, [...(row.get(column) ?? []), item]);
    cells.set(person, row);
  };
  for (const item of tasksOf(items)) {
    if (item.done) continue;
    const column = columnOf(dueDay(item, zone), today, monday);
    const open = item.assignees.filter((person) => person.doneAt === null);
    if (!open.length) put(NOBODY, column, item);
    for (const person of open) put(person.user, column, item);
  }
  const people = [...cells.keys()].sort(byName);
  return { people, columns, cells };
}

export function WorkloadView({ items, onDetails, nameOf }: Readonly<ViewProps>) {
  const zone = localTimeZone();
  const locale = formatLocale();
  const today = zonedParts(Date.now(), zone).date;
  const weekStart = weekStartFor(locale);
  const load = useMemo(() => workloadOf(items, today, weekStart, zone), [items, today.year, today.month, today.day, weekStart]);
  if (!load.people.length) return <p class="lists-quiet">{t('lists.workload.empty')}</p>;
  const monday = startOfWeek(today, weekStart);
  const heading = (column: Column) => {
    if (column === 'overdue') return t('lists.workload.overdue');
    if (column === 'later') return t('lists.workload.later');
    if (column === 'none') return t('lists.workload.noDate');
    if (column === 0) return t('lists.workload.thisWeek');
    return formatDate(addDays(monday, column * 7), { day: 'numeric', month: 'short' }, locale);
  };
  const most = Math.max(1, ...load.people.flatMap((person) => [...(load.cells.get(person)?.values() ?? [])].map((tasks) => tasks.length)));
  return (
    <div class="lists-workload" role="region" aria-label={t('lists.view.workload')}>
      <table class="lists-workload-table">
        <thead>
          <tr>
            <th scope="col">{t('lists.workload.person')}</th>
            {load.columns.map((column) => (
              <th key={String(column)} scope="col" data-column={typeof column === 'number' ? 'week' : column}>
                {heading(column)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {load.people.map((person) => (
            <tr key={person || 'nobody'}>
              <th scope="row">{person === NOBODY ? t('lists.workload.nobody') : nameOf(person)}</th>
              {load.columns.map((column) => {
                const tasks = load.cells.get(person)?.get(column) ?? [];
                const first = tasks[0];
                const level = tasks.length ? Math.ceil((tasks.length / most) * 4) : 0;
                return (
                  <td key={String(column)} data-level={level} data-column={typeof column === 'number' ? 'week' : column}>
                    {first ? (
                      <button
                        type="button"
                        class="lists-workload-cell"
                        title={tasks.map((task) => task.text || t('lists.item.empty')).join('\n')}
                        aria-label={t('lists.workload.cell', { count: tasks.length, person: person === NOBODY ? t('lists.workload.nobody') : nameOf(person), when: heading(column) })}
                        onClick={() => onDetails(first.id)}
                      >
                        {tasks.length}
                      </button>
                    ) : null}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
