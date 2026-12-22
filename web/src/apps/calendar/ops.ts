// What people do to events: answer, move, delete, duplicate, copy, export.
// Repeats ask "this / this and following / all"; meetings ask whether to tell
// the guests. Every change offers Undo.
import type { MessageKey } from '@contracts/ui';
import type { ChangeHandle } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { choose } from './ask';
import type { Choice } from './ask';
import { createEvent, destroyEvent, failureText, updateEvent } from './data';
import { copyOf, moveChanges, planDelete, planEdit } from './model/edit';
import type { EditPlan, Scope } from './model/edit';
import { syncMeetAfter } from './meet';
import { icsName, toIcs } from './model/ics';
import { joinLink } from './model/links';
import type { Occurrence } from './model/occurrences';
import { findMe, hasGuests, iOrganize, rsvpPatch } from './model/people';
import { isRecurring } from './model/recur';
import { durationOfMinutes, durationMinutes } from './model/time';
import type { CalendarEvent, ParticipationStatus } from './model/types';
import { placeUrl } from './range';
import { noteEventChanged } from './refs/sync';

/** What's being done to an event, for the questions asked first. */
export type ChangeVerb = 'edit' | 'delete' | 'move';

/** For one occurrence of a repeat: which ones the change is for (null when cancelled). */
const SCOPE_TITLE: Readonly<Record<ChangeVerb, MessageKey>> = {
  edit: 'calendar.scope.editTitle',
  delete: 'calendar.scope.deleteTitle',
  move: 'calendar.scope.moveTitle',
};

const RSVP_DONE: Readonly<Partial<Record<string, MessageKey>>> = {
  accepted: 'calendar.rsvp.done.accepted',
  declined: 'calendar.rsvp.done.declined',
};

export async function askScope(occurrence: Occurrence, verb: ChangeVerb): Promise<Scope | null> {
  if (!isRecurring(occurrence.base) || occurrence.recurrenceId === null) return 'all';
  const choices: Choice<Scope>[] = [
    { value: 'this', label: t('calendar.scope.this'), icon: 'calendar' },
    { value: 'following', label: t('calendar.scope.following'), icon: 'calendar-days' },
    { value: 'all', label: t('calendar.scope.all'), icon: 'calendar-clock' },
  ];
  return choose(t(SCOPE_TITLE[verb]), choices);
}

/** For meetings I organise: tell the guests? (null when cancelled). Attendees change only their copy. */
export async function askNotify(occurrence: Occurrence, mine: ReadonlySet<string>, verb: ChangeVerb): Promise<boolean | null> {
  const event = occurrence.base;
  if (!hasGuests(event)) return false;
  if (!iOrganize(event, mine)) {
    if (verb === 'delete') return true; // the server tells the organiser I declined
    const ok = await choose(t('calendar.notify.copyTitle'), [{ value: 'copy', label: t('calendar.notify.myCopy'), description: t('calendar.notify.myCopyHint'), variant: 'primary' }]);
    return ok === null ? null : false;
  }
  const answer = await choose(
    verb === 'delete' ? t('calendar.notify.cancelTitle') : t('calendar.notify.updateTitle'),
    [
      { value: 'send', label: verb === 'delete' ? t('calendar.notify.sendCancel') : t('calendar.notify.send'), variant: 'primary', icon: 'mail' },
      { value: 'quiet', label: t('calendar.notify.dontSend'), description: t('calendar.notify.dontSendHint') },
    ],
  );
  return answer === null ? null : answer === 'send';
}

/** Send a plan's changes; resolves once queued. Undo reverses all of them. */
export function runPlan(account: string, plan: EditPlan, notify: boolean, label: string): ChangeHandle[] {
  const handles: ChangeHandle[] = [];
  if (plan.update) handles.push(updateEvent(account, plan.update.id, plan.update.patch, { notify, label }));
  if (plan.create) handles.push(createEvent(account, plan.create, { notify, label }));
  if (plan.destroy) handles.push(destroyEvent(account, plan.destroy, { notify, label }));
  return handles;
}

/** A toast that says it's done (or failed), with Undo. */
export function report(handles: readonly ChangeHandle[], message: string): void {
  if (!handles.length) return;
  const undo = () => Promise.all([...handles].reverse().map((handle) => handle.undo())).then(() => undefined);
  toast({ message, undo });
  void Promise.all(handles.map((handle) => handle.done)).catch((error: unknown) => {
    toast({ message: failureText(error), tone: 'error' });
  });
}

export async function answer(occurrence: Occurrence, status: ParticipationStatus, mine: ReadonlySet<string>, comment?: string | null, scope?: Scope): Promise<void> {
  const me = findMe(occurrence.event, mine) ?? findMe(occurrence.base, mine);
  if (!me) throw new Error('not invited');
  const chosen = scope ?? (isRecurring(occurrence.base) && occurrence.recurrenceId ? await askScope(occurrence, 'edit') : 'all');
  if (!chosen) return;
  const patch = rsvpPatch(me.key, status, comment);
  const plan = chosen === 'this' ? planEdit(occurrence.base, occurrence.recurrenceId, 'this', patch) : { update: { id: occurrence.base.id, patch } };
  const handles = runPlan(occurrence.account, plan, true, t('calendar.change.rsvp'));
  report(handles, t(RSVP_DONE[status] ?? 'calendar.rsvp.done.tentative'));
  await Promise.all(handles.map((handle) => handle.queued));
}

export async function remove(occurrence: Occurrence, mine: ReadonlySet<string>): Promise<void> {
  const scope = await askScope(occurrence, 'delete');
  if (!scope) return;
  const notify = await askNotify(occurrence, mine, 'delete');
  if (notify === null) return;
  const plan = planDelete(occurrence.base, occurrence.recurrenceId, scope);
  const handles = runPlan(occurrence.account, plan, notify, t('calendar.change.delete'));
  report(handles, t('calendar.deleted'));
  // An Aird Meet link: the server deletes the meeting once the event is gone (or follows what's left of a repeat).
  syncMeetAfter(handles, joinLink(occurrence.base), occurrence.base.uid);
  await Promise.all(handles.map((handle) => handle.queued));
}

/** Move by `minutes` and grow by `grow` minutes (drag in a view). */
export async function move(occurrence: Occurrence, minutes: number, grow: number, mine: ReadonlySet<string>): Promise<void> {
  if (!minutes && !grow) return;
  const scope = await askScope(occurrence, 'move');
  if (!scope) return;
  const notify = await askNotify(occurrence, mine, 'move');
  if (notify === null) return;
  const length = durationMinutes(occurrence.event.duration);
  const allDay = Boolean(occurrence.event.showWithoutTime);
  const changes = moveChanges(occurrence.event, minutes, grow, () => durationOfMinutes(Math.max(allDay ? 1440 : 15, length + grow), allDay));
  const plan = planEdit(occurrence.base, occurrence.recurrenceId, scope, changes);
  const handles = runPlan(occurrence.account, plan, notify, t('calendar.change.move'));
  report(handles, t('calendar.moved'));
  syncMeetAfter(handles, joinLink(occurrence.base), occurrence.base.uid);
  // References to it: shared copies say "Moved to …".
  noteEventChanged(handles, occurrence.account, occurrence.eventId);
  await Promise.all(handles.map((handle) => handle.queued));
}

/** A new event like this one (this occurrence only, without the repeat). */
export function duplicateOf(occurrence: Occurrence, calendarId?: string): Record<string, unknown> {
  const copy = copyOf(occurrence.event);
  for (const key of ['recurrenceRule', 'recurrenceRules', 'recurrenceOverrides', 'excludedRecurrenceRule', 'excludedRecurrenceRules']) delete copy[key];
  copy.title = occurrence.event.title ?? '';
  if (calendarId) copy.calendarIds = { [calendarId]: true };
  // A copy is mine: no guests, no organiser.
  delete copy.participants;
  delete copy.organizerCalendarAddress;
  delete copy.replyTo;
  return copy;
}

/** Copy the whole event (with its repeat) into another calendar, possibly in another account. */
export async function copyTo(occurrence: Occurrence, account: string, calendarId: string): Promise<void> {
  const copy = copyOf(occurrence.base);
  copy.calendarIds = { [calendarId]: true };
  delete copy.participants;
  delete copy.organizerCalendarAddress;
  delete copy.replyTo;
  const handle = createEvent(account, copy, { label: t('calendar.change.copy') });
  report([handle], t('calendar.copied'));
  await handle.queued;
}

/** Hand a file to the browser to save. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Save events as an .ics file. */
export function download(events: readonly CalendarEvent[], name: string): void {
  const text = toIcs(events, { name });
  saveBlob(new Blob([text], { type: 'text/calendar;charset=utf-8' }), `${icsName(name)}.ics`);
}

export function linkTo(occurrence: Occurrence): string {
  return new URL(
    placeUrl({ account: occurrence.account, event: occurrence.eventId, occurrence: occurrence.recurrenceId }),
    globalThis.location.origin,
  ).href;
}

export async function copyLink(occurrence: Occurrence): Promise<void> {
  await navigator.clipboard.writeText(linkTo(occurrence));
  toast(t('calendar.linkCopied'));
}
