// Planner parts of a list's lines (docs/planner-api.md §2, §3): who may do
// what with a task, the counts its row shows (sub-tasks done, people finished,
// what it waits on) and the changes behind its buttons (take, drop, finish,
// status, priority). Shown only with the 'planner' flag (plannerOn).
import { t } from '@shell';
import type { Assignee, ListRole, TaskPriority, TaskStatus } from '@lib/planner/types';
import type { ItemRecord, ItemSend, ItemShown, ListRecord } from './model';
import { branchEnd, statusFor } from './model';
import { changeItems } from './store';

export { plannerOn } from '../e2ee/sealed';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The reader's role: the server's, else worked out as before roles (editors, viewers of read-only lists). */
export function roleOf(list: ListRecord, me: string): ListRole {
  if (list.role) return list.role;
  if (same(list.organizer, me)) return 'owner';
  return list.canEdit ? 'editor' : 'viewer';
}

export const isAssigned = (item: ItemRecord, me: string): boolean => item.assignees.some((person) => same(person.user, me));
const isLinePerson = (item: ItemRecord, me: string): boolean => item.members.some((name) => same(name, me));

/** Take, drop or finish a task: everyone but viewers (line people of their line). */
export function mayTake(list: ListRecord, item: ItemRecord, me: string): boolean {
  if (item.kind !== 'checkbox') return false;
  const role = roleOf(list, me);
  if (role === 'viewer') return !list.readOnly && isLinePerson(item, me);
  return true;
}

/** Comment on a line: everyone but viewers. */
export function mayComment(list: ListRecord, item: ItemRecord, me: string): boolean {
  return roleOf(list, me) !== 'viewer' || (!list.readOnly && isLinePerson(item, me));
}

/** Tick a task or change its status: who may edit it, and commenters it is assigned to. */
export function mayTick(list: ListRecord, item: ItemRecord, me: string): boolean {
  if (item.kind !== 'checkbox') return false;
  if (list.canEdit || (!list.readOnly && isLinePerson(item, me))) return true;
  return roleOf(list, me) === 'commenter' && isAssigned(item, me);
}

/** "2 of 5": the checkboxes under a line, done and all (worked out from the outline as it is now). */
export function subtasksOf(items: readonly ItemRecord[], item: ItemRecord): { readonly done: number; readonly total: number } | null {
  const index = items.findIndex((entry) => entry.id === item.id);
  if (index < 0) return item.subtasks;
  let done = 0;
  let total = 0;
  for (const entry of items.slice(index + 1, branchEnd(items, index))) {
    if (entry.kind !== 'checkbox') continue;
    total += 1;
    if (entry.done) done += 1;
  }
  return total ? { done, total } : null;
}

/** The open lines a task waits on (blockedBy), in outline order. */
export function blockersOf(items: readonly ItemRecord[], item: ItemRecord): ItemRecord[] {
  if (!item.blockedBy.length) return [];
  const wanted = new Set(item.blockedBy);
  return items.filter((entry) => wanted.has(entry.id) && !entry.done);
}

/** "2 of 3" for a task everyone must finish. */
export function finishedOf(item: ItemRecord): { readonly done: number; readonly total: number } | null {
  if (!item.allMustFinish || !item.assignees.length) return null;
  return { done: item.assignees.filter((person) => person.doneAt !== null).length, total: item.assignees.length };
}

/** Whether a task shows anything of the Planner (so plain lists look as before). */
export function hasTaskParts(item: ItemRecord): boolean {
  return item.kind === 'checkbox' && (item.assignees.length > 0 || item.priority !== 'none' || (item.status !== 'todo' && item.status !== 'done') || item.blockedBy.length > 0 || item.repeat !== null || item.startAt !== null);
}

// ------------------------------------------------------------------ changes

function send(list: ListRecord, item: ItemRecord, patch: ItemSend, label: string, shown?: ItemShown): void {
  changeItems(list.id, { update: { [item.id]: patch }, label, ...(shown ? { shown: { [item.id]: shown } } : {}) });
}

export function takeTask(list: ListRecord, item: ItemRecord, me: string): void {
  if (isAssigned(item, me)) return;
  send(list, item, { take: true }, t('lists.task.change.take'), { assignees: [...item.assignees, { user: me, doneAt: null }] });
}

export function dropTask(list: ListRecord, item: ItemRecord, me: string): void {
  if (!isAssigned(item, me)) return;
  send(list, item, { drop: true }, t('lists.task.change.drop'), { assignees: item.assignees.filter((person) => !same(person.user, me)) });
}

/** Finish (or un-finish) the reader's own part of a task everyone must finish. */
export function finishPart(list: ListRecord, item: ItemRecord, me: string, finished: boolean): void {
  const at = finished ? new Date().toISOString() : null;
  const assignees: Assignee[] = item.assignees.map((person) => (same(person.user, me) ? { ...person, doneAt: at } : person));
  const all = assignees.every((person) => person.doneAt !== null);
  send(list, item, { finish: finished }, t(finished ? 'lists.task.change.finish' : 'lists.task.change.unfinish'), { assignees, done: all, status: statusFor(all, item.status) });
}

export function setStatus(list: ListRecord, item: ItemRecord, status: TaskStatus): void {
  if (item.status === status) return;
  send(list, item, { status }, t('lists.task.change.status', { status: t(`lists.task.status.${status}`) }));
}

export function setPriority(list: ListRecord, item: ItemRecord, priority: TaskPriority): void {
  if (item.priority === priority) return;
  send(list, item, { priority }, t('lists.task.change.priority'));
}

/** Set who has a task (the whole list of usernames). */
export function setAssignees(list: ListRecord, item: ItemRecord, users: readonly string[]): void {
  const assignees = users.map((user) => item.assignees.find((person) => same(person.user, user)) ?? { user, doneAt: null });
  send(list, item, { assignees: users }, t('lists.task.change.assign'), { assignees });
}

/**
 * The tick on a task: on one everyone must finish, the reader's own part when
 * they have it; otherwise done or not done for everyone.
 */
export function tickTask(list: ListRecord, item: ItemRecord, me: string, plannerShown: boolean): boolean {
  if (plannerShown && item.allMustFinish && isAssigned(item, me)) {
    const mine = item.assignees.find((person) => same(person.user, me));
    finishPart(list, item, me, mine?.doneAt === null);
    return true;
  }
  return false;
}
