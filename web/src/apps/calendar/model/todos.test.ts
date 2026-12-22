// The to-do model: which day a task shows on, overdue, sealed titles, and the
// quick change a move sends (a pinned "now": Wed 16 Dec 2026, 08:00 UTC).
import { describe, expect, it } from 'vitest';
import type { TaskItem } from '@lib/planner/types';
import { copyTitle, copyTitles, moveChange, quickDays, todoOf, todosByDay } from './todos';

const NOW = Date.parse('2026-12-16T08:00:00Z');
const TODAY = { year: 2026, month: 12, day: 16 };
const options = { zone: 'UTC', today: TODAY, now: NOW, sealedTitle: 'Task' };

function task(extra: Partial<TaskItem>): TaskItem {
  return {
    id: 't',
    listId: 'L',
    kind: 'checkbox',
    text: 'Pay rent',
    done: false,
    depth: 0,
    order: 'a',
    labels: [],
    notes: '',
    dueAt: null,
    remindAt: null,
    members: [],
    createdAt: '',
    updatedAt: '',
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
    ...extra,
  };
}

describe('to-dos', () => {
  it('shows an open task that is past due on today, and a done one on its day', () => {
    const late = todoOf(task({ dueDate: '2026-12-14' }), null, options)!;
    expect(late).toMatchObject({ overdue: true, day: TODAY, dueDay: { year: 2026, month: 12, day: 14 }, time: null });
    const done = todoOf(task({ dueDate: '2026-12-14', done: true, status: 'done' }), null, options)!;
    expect(done).toMatchObject({ overdue: false, done: true, day: { year: 2026, month: 12, day: 14 } });
    // Due today at 07:00 (an hour ago): overdue, still today.
    const early = todoOf(task({ dueAt: '2026-12-16T07:00:00Z' }), null, options)!;
    expect(early).toMatchObject({ overdue: true, day: TODAY, time: Date.parse('2026-12-16T07:00:00Z') });
    // Due today without a time: not overdue until tomorrow.
    expect(todoOf(task({ dueDate: '2026-12-16' }), null, options)?.overdue).toBe(false);
  });

  it('leaves out tasks without a day and lines that are not tasks', () => {
    expect(todoOf(task({}), null, options)).toBeNull();
    expect(todoOf(task({ kind: 'bullet', dueDate: '2026-12-16' }), null, options)).toBeNull();
  });

  it('reads a sealed title from the calendar copy, else says Task', () => {
    const sealed = 'e2e1.1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB';
    const list = { id: 'L', title: sealed, e2e: true, role: 'editor' as const, organizer: 'ben' };
    expect(todoOf(task({ text: sealed, dueDate: '2026-12-17' }), list, options)).toMatchObject({ title: 'Task', sealed: true, listName: '' });
    const titles = copyTitles([{ id: 'e', uid: 'aird-list-abcdefghijklmnop-ana@example.com', title: '☐ Plan the party' }]);
    expect(titles.get('abcdefghijklmnop')).toBe('Plan the party');
    expect(todoOf(task({ id: 'abcdefghijklmnop', text: sealed, dueDate: '2026-12-17' }), list, { ...options, titles })).toMatchObject({ title: 'Plan the party', sealed: false });
    expect(copyTitle('☐ Aird task')).toBe('');
  });

  it('moves a day-only task by its date and keeps a time of day', () => {
    const friday = { year: 2026, month: 12, day: 18 };
    expect(moveChange({ item: task({}), time: null }, friday, 'Asia/Kolkata')).toEqual({ dueDate: '2026-12-18', dueAt: '2026-12-18T03:30:00.000Z' });
    expect(moveChange({ item: task({}), time: Date.parse('2026-12-16T17:00:00Z') }, friday, 'UTC')).toEqual({ dueAt: '2026-12-18T17:00:00.000Z' });
  });

  it('offers today, tomorrow and next Monday', () => {
    expect(quickDays(TODAY)).toEqual({ today: TODAY, tomorrow: { year: 2026, month: 12, day: 17 }, nextWeek: { year: 2026, month: 12, day: 21 } });
    // On a Monday, next Monday is a week on.
    expect(quickDays({ year: 2026, month: 12, day: 21 }).nextWeek).toEqual({ year: 2026, month: 12, day: 28 });
  });

  it('groups by the day they show on', () => {
    const list = [todoOf(task({ id: 'a', dueDate: '2026-12-14' }), null, options)!, todoOf(task({ id: 'b', dueDate: '2026-12-16' }), null, options)!];
    expect([...todosByDay(list).entries()].map(([day, todos]) => [day, todos.map((todo) => todo.key)])).toEqual([['2026-12-16', ['a', 'b']]]);
  });
});
