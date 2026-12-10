// The person's calendar, from Mail: find an event by its UID, add one, update
// it, or remove it (invitations, travel cards, "turn into an event"). Through
// the JMAP gateway, in the session's calendar account.
import { CAPABILITIES, getEngine } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@shell';

type Args = Readonly<Record<string, unknown>>;

export interface CalendarInfo {
  readonly id: string;
  readonly name: string;
  readonly isDefault: boolean;
}

export interface FoundEvent {
  readonly id: string;
  readonly sequence: number;
}

/** The account that holds the person's calendars, or null when they have none. */
export function calendarAccount(): string | null {
  return getEngine().session.value?.primaryAccounts[CAPABILITIES.calendars] ?? null;
}

/** Calendars the person can add events to, the default first. */
export async function writableCalendars(account: string): Promise<CalendarInfo[]> {
  const [answer] = await getEngine().jmap([['Calendar/get', { accountId: account, ids: null, properties: ['id', 'name', 'isDefault', 'myRights'] }]]);
  const list = (answer?.list ?? []) as Args[];
  return list
    .filter((item) => (item.myRights as Args | undefined)?.mayAddItems !== false)
    .map((item) => ({ id: String(item.id), name: typeof item.name === 'string' ? item.name : '', isDefault: item.isDefault === true }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

/** The event with this UID in the person's calendars, if there is one. */
export async function findEvent(account: string, uid: string): Promise<FoundEvent | null> {
  if (!uid) return null;
  const [, got] = await getEngine().jmap([
    ['CalendarEvent/query', { accountId: account, filter: { uid }, limit: 10 }],
    ['CalendarEvent/get', { accountId: account, '#ids': { resultOf: 0, path: '/ids' }, properties: ['id', 'uid', 'sequence'] }],
  ]);
  // The filter may not be understood: the event must really have the UID.
  const found = ((got?.list ?? []) as Args[]).find((item) => item.uid === uid);
  return found ? { id: String(found.id), sequence: typeof found.sequence === 'number' ? found.sequence : 0 } : null;
}

function refused(answer: Args | undefined, key: string, kind: 'notCreated' | 'notUpdated' | 'notDestroyed'): string | null {
  const error = (answer?.[kind] as Readonly<Record<string, Args>> | undefined)?.[key];
  if (!error) return null;
  if (typeof error.description === 'string' && error.description) return error.description;
  return typeof error.type === 'string' ? error.type : 'refused';
}

/** Add an event to a calendar (the default one unless asked); returns its id. */
export async function createEvent(account: string, event: Args, calendarId?: string): Promise<string> {
  const target = calendarId ?? (await writableCalendars(account))[0]?.id;
  if (!target) throw new Error(t('mail.calendar.none'));
  const [answer] = await getEngine().jmap([['CalendarEvent/set', { accountId: account, create: { e: { ...event, calendarIds: { [target]: true } } } }]]);
  const id = (answer?.created as Readonly<Record<string, Args>> | undefined)?.e?.id;
  if (typeof id !== 'string') throw new Error(refused(answer, 'e', 'notCreated') ?? t('mail.calendar.addFailed'));
  return id;
}

export async function updateEvent(account: string, id: string, patch: Args): Promise<void> {
  const [answer] = await getEngine().jmap([['CalendarEvent/set', { accountId: account, update: { [id]: patch } }]]);
  const why = refused(answer, id, 'notUpdated');
  if (why) throw new Error(why);
}

export async function removeEvent(account: string, id: string): Promise<void> {
  const [answer] = await getEngine().jmap([['CalendarEvent/set', { accountId: account, destroy: [id] }]]);
  const why = refused(answer, id, 'notDestroyed');
  if (why) throw new Error(why);
}

/** Properties an update may set: the event's own, not where it lives or who made it. */
function patchOf(event: Args): Args {
  return Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'uid' && key !== 'calendarIds'));
}

/**
 * Add the event, or bring the copy already in the calendar up to date. The
 * toast's Undo takes the new event away again.
 */
export async function addOrUpdate(event: Args & { readonly uid: string }, title: string): Promise<'added' | 'updated'> {
  const account = calendarAccount();
  if (!account) throw new Error(t('mail.calendar.none'));
  const found = await findEvent(account, event.uid);
  if (found) {
    await updateEvent(account, found.id, patchOf(event));
    toast({ message: t('mail.calendar.updated', { title }), tone: 'success' });
    return 'updated';
  }
  const id = await createEvent(account, event);
  toast({ message: t('mail.calendar.added', { title }), tone: 'success', undo: () => removeEvent(account, id) });
  return 'added';
}
