// Mail back from snooze: snoozing marks it ($wassnoozed); when Aird's timer
// brings it back to the Inbox, the Inbox lists it in "Back from snooze" at the
// top. Once the person has opened it and moved on, the mark goes and it sorts
// with the rest. (Moving it anywhere clears the mark too: data/mutate.ts.)
import { getEngine } from '@engine';
import { t } from '@shell';
import { applyUpdates } from '../data/mutate';
import { has, KEYWORD, whereOf, type Email } from '../data/types';
import { membersOf } from './threads';

const SNOOZED = '$snoozed';

/** Whether a message came back from snooze (marked, and no longer snoozed). */
export function backFromSnooze(email: Email | null | undefined): boolean {
  return has(email?.keywords, KEYWORD.wasSnoozed) && !has(email?.keywords, SNOOZED);
}

/** The patches that settle a message (or its conversation) after it was read: the mark goes. */
export function settlePatches(emails: readonly (Email | null | undefined)[]): Map<string, Record<string, unknown>> {
  const update = new Map<string, Record<string, unknown>>();
  for (const email of emails) if (email && backFromSnooze(email)) update.set(email.id, { [`keywords/${KEYWORD.wasSnoozed}`]: null });
  return update;
}

/** After the person leaves a message that came back from snooze, it stops floating at the top. */
export function settleReturned(account: string, id: string, conversations: boolean): void {
  const engine = getEngine();
  const ids = conversations ? membersOf(account, id) : [id];
  const update = settlePatches(ids.map((member) => engine.record<Email>(whereOf(account, 'Email'), member).peek()));
  if (update.size) applyUpdates(account, update, t('mail.snooze.settled')).done.catch(() => undefined);
}
