// My tasks in order, filtered, and moved to another day: pure functions, with
// "today" and the zone given.
import { describe, expect, it } from 'vitest';
import type { TaskItem } from '@lib/planner/types';
import type { MyTask } from './group';
import { filterTasks, groupTasks, isFiltered, isLate, moveTo, NO_FILTER, WEEK_DAYS } from './group';

const TODAY = { year: 2026, month: 12, day: 22 };
const ZONE = 'UTC';

function task(id: string, extra: Partial<TaskItem> = {}): MyTask {
  return {
    id,
    listId: 'L1',
    kind: 'checkbox',
    text: id,
    done: false,
    depth: 0,
    order: 'a',
    labels: [],
    notes: '',
    dueAt: null,
    remindAt: null,
    members: [],
    createdAt: '2026-12-01T09:00:00Z',
    updatedAt: '2026-12-01T09:00:00Z',
    status: 'todo',
    priority: 'none',
    startAt: null,
    dueDate: null,
    repeat: null,
    assignees: [],
    allMustFinish: false,
    blockedBy: [],
    commentCount: 0,
    subtasks: null,
    list: { id: 'L1', title: 'Home', e2e: false, role: 'owner', organizer: 'ana' },
    ...extra,
  };
}

describe('My tasks by day', () => {
  it('puts overdue first, then today and every coming day of the week, later days, and no date last', () => {
    const groups = groupTasks(
      [
        task('late', { dueAt: '2026-12-20T09:00:00Z', dueDate: '2026-12-20' }),
        task('today', { dueAt: '2026-12-22T15:00:00Z' }),
        task('later', { dueAt: '2027-01-15T09:00:00Z', dueDate: '2027-01-15' }),
        task('undated'),
      ],
      TODAY,
      ZONE,
    );
    expect(groups.map((group) => group.key)).toEqual(['overdue', ...Array.from({ length: WEEK_DAYS }, (_, step) => `day:2026-12-${22 + step}`), 'day:2027-01-15', 'none']);
    expect(groups[0]?.tasks.map((entry) => entry.id)).toEqual(['late']);
    expect(groups[1]?.tasks.map((entry) => entry.id)).toEqual(['today']);
    expect(groups.at(-1)?.tasks.map((entry) => entry.id)).toEqual(['undated']);
  });

  it('leaves out Overdue when nothing is late, and never counts a finished task as late', () => {
    const groups = groupTasks([task('old', { done: true, status: 'done', dueAt: '2026-12-01T09:00:00Z', dueDate: '2026-12-01' })], TODAY, ZONE);
    expect(groups.some((group) => group.key === 'overdue')).toBe(false);
    expect(isLate(task('x', { dueAt: '2026-12-21T09:00:00Z' }), TODAY, ZONE)).toBe(true);
    expect(isLate(task('x', { done: true, dueAt: '2026-12-21T09:00:00Z' }), TODAY, ZONE)).toBe(false);
  });

  it('orders a day: open first, then by time, priority and words', () => {
    const [today] = groupTasks(
      [
        task('done', { done: true, dueAt: '2026-12-22T08:00:00Z' }),
        task('b-normal', { dueAt: '2026-12-22T12:00:00Z', priority: 'normal' }),
        task('a-urgent', { dueAt: '2026-12-22T12:00:00Z', priority: 'urgent' }),
        task('early', { dueAt: '2026-12-22T09:00:00Z' }),
      ],
      TODAY,
      ZONE,
    );
    expect(today?.tasks.map((entry) => entry.id)).toEqual(['early', 'a-urgent', 'b-normal', 'done']);
  });

  it('reads a day-only task by its day in any zone', () => {
    // 09:00 on the 23rd in UTC is still the 22nd in Honolulu; the day is what counts.
    const groups = groupTasks([task('day', { dueAt: '2026-12-23T09:00:00Z', dueDate: '2026-12-23' })], TODAY, 'Pacific/Honolulu');
    expect(groups.find((group) => group.tasks.length)?.key).toBe('day:2026-12-23');
  });
});

describe('My tasks filters', () => {
  const tasks = [task('a', { listId: 'L1', labels: ['home'], priority: 'high' }), task('b', { listId: 'L2', labels: ['work'] }), task('c', { listId: 'L2', priority: 'urgent' })];

  it('filters by list, tag and priority together', () => {
    expect(filterTasks(tasks, NO_FILTER)).toHaveLength(3);
    expect(filterTasks(tasks, { ...NO_FILTER, listIds: ['L2'] }).map((entry) => entry.id)).toEqual(['b', 'c']);
    expect(filterTasks(tasks, { ...NO_FILTER, labels: ['home'] }).map((entry) => entry.id)).toEqual(['a']);
    expect(filterTasks(tasks, { listIds: ['L2'], labels: [], priority: ['urgent'] }).map((entry) => entry.id)).toEqual(['c']);
    expect(isFiltered(NO_FILTER)).toBe(false);
    expect(isFiltered({ ...NO_FILTER, priority: ['low'] })).toBe(true);
  });
});

describe('moving a task to another day', () => {
  it('keeps a time, keeps a day-only task day-only, and sends both fields', () => {
    const next = { year: 2026, month: 12, day: 24 };
    expect(moveTo({ dueAt: '2026-12-22T15:30:00Z', dueDate: null }, next, ZONE)).toEqual({ dueAt: '2026-12-24T15:30:00.000Z', dueDate: null });
    expect(moveTo({ dueAt: '2026-12-22T09:00:00Z', dueDate: '2026-12-22' }, next, ZONE)).toEqual({ dueAt: '2026-12-24T09:00:00.000Z', dueDate: '2026-12-24' });
    expect(moveTo({ dueAt: null, dueDate: null }, next, 'Asia/Kolkata')).toEqual({ dueAt: '2026-12-24T03:30:00.000Z', dueDate: '2026-12-24' });
    expect(moveTo({ dueAt: '2026-12-22T09:00:00Z', dueDate: null }, null, ZONE)).toEqual({ dueAt: null, dueDate: null });
  });
});
