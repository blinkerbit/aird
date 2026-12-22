// Saving a meeting, end to end where it can be (docs/build-notes/e2ee-built-G.md "Meetings").
//
// A new invite-only meeting, when the e2ee flag is on, this device holds keys
// and everyone invited has turned encryption on, is made without its title
// (POST /api/meet {e2e: true}). The server makes the room, a random short name
// and the calendar event "Aird meeting", and says whether its space is ready.
// This device then makes the space's first key, seals the title and sends it
// with a sealed invite (PATCH {title, push}). When the space can't be end to
// end after all, the plain title follows instead.
//
// An edit seals the new title whenever the meeting's space is end to end. With
// the flag off every call here is the plain one it always was.
import type { E2EELib } from '@kit/e2ee/lib';
import type { SealedPush } from '@lib/e2ee/types';
import { t } from '@shell';
import type { MadeMeeting, Meeting, MeetingDetail, MeetingDraft, Schedule } from './api';
import { createMeeting, scheduleMeeting, sealTitles, updateMeeting } from './api';
import { formatWhen } from './format';
import { e2eeFlag, keysOn, meetSpace, rememberOpened, TITLE_FIELD } from './sealed';

/** At most this many people are checked in one keys request. */
const PEOPLE_MAX = 100;

/** lib/e2ee when a new meeting like `draft` should be made end to end; null for a plain one. */
async function e2eFor(draft: MeetingDraft, me: string): Promise<E2EELib | null> {
  if (!e2eeFlag() || draft.visibility !== 'private') return null;
  const lib = await keysOn();
  if (!lib) return null;
  const people = [...new Set(draft.participants)].filter((name) => name && name !== me);
  if (people.length > PEOPLE_MAX) return null;
  if (people.length === 0) return lib;
  try {
    const query = people.map((name) => `u=${encodeURIComponent(name)}`).join('&');
    const answer = await lib.keysRequest<{ people?: readonly { user?: string; state?: string }[] }>('GET', `/api/keys/people?${query}`);
    const on = new Set((answer.people ?? []).filter((person) => person.state === 'on').map((person) => person.user));
    return people.every((name) => on.has(name)) ? lib : null;
  } catch {
    return null;
  }
}

function make(draft: MeetingDraft, schedule: Schedule | null, e2e: boolean): Promise<MadeMeeting> {
  const options = e2e ? { e2e: true } : {};
  return schedule ? scheduleMeeting(draft, schedule, options) : createMeeting(draft, options);
}

/** The invite's words, sealed with the title (what the invitees' lock screens show). */
function inviteBody(me: string, schedule: Schedule): string {
  return t('meet.e2e.invitePush', { name: me, when: formatWhen(schedule.start) });
}

/** The title (sealed when the space is end to end) and its invite, for a meeting made without one. */
async function sealedTitle(lib: E2EELib, meeting: MadeMeeting, title: string, me: string, schedule: Schedule | null): Promise<{ title: string; push?: SealedPush } | null> {
  if (!meeting.e2eReady) return null;
  const handle = lib.space(meetSpace(meeting.id));
  try {
    if (!(await handle.ensure())) return null;
    const sealed = await handle.seal(TITLE_FIELD, title);
    rememberOpened(sealed, title);
    if (!schedule) return { title: sealed };
    const push = await handle.sealPush({ title, body: inviteBody(me, schedule), ...(meeting.joinPath ? { url: meeting.joinPath } : {}) });
    return { title: sealed, push };
  } catch (error) {
    console.warn('Meet: making the meeting end-to-end failed; its title goes plain', error);
    return null;
  }
}

/** A new meeting: end to end when it can be, else as always. */
export async function saveNew(draft: MeetingDraft, schedule: Schedule | null, me: string): Promise<Meeting> {
  const lib = await e2eFor(draft, me);
  const meeting = await make(draft, schedule, lib !== null);
  if (!lib) return meeting;
  // Sent without its title: the sealed one follows, or the plain one when the space can't be end to end.
  const sealed = meeting.titlePending ? await sealedTitle(lib, meeting, draft.title, me, schedule) : null;
  try {
    return sealed ? await updateMeeting(meeting.id, { title: sealed.title }, sealed.push) : await updateMeeting(meeting.id, { title: draft.title });
  } catch (error) {
    // The meeting is made; it shows as untitled until it is edited.
    console.warn('Meet: the new meeting was made, but its title was not saved', error);
    return meeting;
  }
}

/** An edit: the title sealed when the meeting is end to end (or its space has become so). */
export async function saveEdit(existing: MeetingDetail, patch: Partial<MeetingDraft>): Promise<MeetingDetail> {
  const title = patch.title;
  if (title === undefined || !e2eeFlag() || existing.visibility !== 'private' || existing.kind === 'booking') return updateMeeting(existing.id, patch);
  const lib = await keysOn();
  if (!lib) return updateMeeting(existing.id, patch); // the server refuses a plain title for an end-to-end meeting
  const handle = lib.space(meetSpace(existing.id));
  if (!existing.e2e) {
    await handle.refresh().catch(() => undefined);
    if (!handle.status.value.e2e) return updateMeeting(existing.id, patch);
  }
  const sealed = await handle.seal(TITLE_FIELD, title);
  rememberOpened(sealed, title);
  return updateMeeting(existing.id, { ...patch, title: sealed });
}

const tried = new Set<string>();

/**
 * The organiser opened a meeting whose space became end to end after it was
 * made (everyone turned encryption on): seal its plain title now. Once per tab.
 * Resolves true when it did.
 */
export async function sealIfDue(meeting: MeetingDetail, me: string): Promise<boolean> {
  if (!e2eeFlag() || meeting.e2e || meeting.organizer !== me || meeting.visibility !== 'private' || meeting.kind === 'booking') return false;
  if (!meeting.title || meeting.titlePending || tried.has(meeting.id)) return false;
  tried.add(meeting.id);
  const lib = await keysOn();
  if (!lib) return false;
  const handle = lib.space(meetSpace(meeting.id));
  try {
    await handle.refresh();
    if (!handle.status.value.e2e) return false;
    const sealed = await handle.seal(TITLE_FIELD, meeting.title);
    rememberOpened(sealed, meeting.title);
    const answer = await sealTitles([{ id: meeting.id, title: sealed, base: meeting.title }]);
    return answer.sealed.includes(meeting.id);
  } catch (error) {
    console.warn('Meet: sealing the title failed (tried again next time)', error);
    tried.delete(meeting.id);
    return false;
  }
}

/** Tests: try sealing again. */
export function forgetTried(): void {
  tried.clear();
}
