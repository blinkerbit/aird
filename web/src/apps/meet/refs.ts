// Meetings as references: '//standup' (docs/references-plan.md, "Signs").
// The suggestions are the meetings in your Meet list, by title or short name
// (the sign alone: the ones running now and coming up first); a meeting's
// token name is its slug. The peek says when it is, who's in it and has Join
// (with "Live now" while a call runs); the large view is the meeting's own
// detail, as in Meet.
//
// The list (GET /api/meet) is read at most every few seconds while typing;
// a change to any meeting (the live 'meet' updates) forgets it and the
// references' answers, so chips' "Live now" follows calls starting and ending.
import type { RefKindDef, RefOption, ResolvedRef } from '@contracts/refs';
import { chatSocket } from '@lib/legacy/chat/socket';
import { invalidateRefs } from '@lib/refs/resolve';
import { listMeetings, type Meeting } from './data/api';
import { meetingHref, meetingStatus, scheduleLine, whenLine } from './data/format';
import { onMeetChange } from './data/live';

const FRESH_MS = 5_000;
let cached: { readonly at: number; readonly load: Promise<Meeting[]> } | null = null;
let unwatch: (() => void) | null = null;

/** Keep chips' Live now current: a meeting changed, so ask again. Once. */
function watchMeetings(): void {
  if (unwatch || !chatSocket().present) return;
  unwatch = onMeetChange(() => {
    cached = null;
    invalidateRefs('meet');
  });
}

export function meetingsNow(): Promise<Meeting[]> {
  watchMeetings();
  if (!cached || Date.now() - cached.at > FRESH_MS) {
    const load = listMeetings();
    cached = { at: Date.now(), load };
    load.catch(() => {
      cached = null;
    });
  }
  return cached.load;
}

/** Tests: read the list again and stop listening. */
export function forgetMeetings(): void {
  cached = null;
  unwatch?.();
  unwatch = null;
}

const ORDER = { in_call: 0, upcoming: 1, ready: 2, past: 3 } as const;

export function meetOption(meeting: Meeting, now = Date.now()): RefOption {
  const status = meetingStatus(meeting, now);
  const when = status === 'upcoming' ? scheduleLine(meeting) : whenLine(meeting, now);
  return {
    kind: 'meet',
    id: meeting.id,
    title: meeting.title || meeting.slug,
    subtitle: [`//${meeting.slug}`, when].filter(Boolean).join(' · '),
    icon: status === 'in_call' ? 'phone' : 'video',
    name: meeting.slug,
  };
}

/** Meetings matching what was typed after '//': running and coming up first, past ones last. */
export function searchMeetings(meetings: readonly Meeting[], typed: string, limit: number, now = Date.now()): RefOption[] {
  const wanted = typed.trim().toLocaleLowerCase();
  const matches = (meeting: Meeting) => !wanted || meeting.title.toLocaleLowerCase().includes(wanted) || meeting.slug.toLowerCase().includes(wanted);
  const startOf = (meeting: Meeting) => Date.parse(meeting.startsAt) || Date.parse(meeting.lastUsedAt) || Date.parse(meeting.createdAt) || 0;
  return meetings
    .filter((meeting) => meeting.slug && matches(meeting))
    .filter((meeting) => wanted !== '' || meetingStatus(meeting, now) !== 'past')
    .map((meeting) => ({ meeting, status: meetingStatus(meeting, now) }))
    .sort((a, b) => {
      const byStatus = ORDER[a.status] - ORDER[b.status];
      if (byStatus) return byStatus;
      // Coming up: soonest first; the rest: most recently used first.
      return a.status === 'upcoming' ? startOf(a.meeting) - startOf(b.meeting) : startOf(b.meeting) - startOf(a.meeting);
    })
    .slice(0, limit)
    .map(({ meeting }) => meetOption(meeting, now));
}

export function meetHref(item: ResolvedRef): string {
  const id = item.entity?.id ?? '';
  return id ? meetingHref(id) : (item.entity?.url ?? '/meet');
}

const meetKind: RefKindDef = {
  kind: 'meet',
  icon: 'video',
  label: 'core.refs.kind.meet',
  search: async (typed, { limit }) => searchMeetings(await meetingsNow(), typed, limit),
  name: (option) => Promise.resolve(option.name ?? option.id),
  peek: () => import('./ui/MeetRefPeek').then((module) => ({ default: module.MeetRefPeek })),
  view: () => import('./ui/MeetRefPeek').then((module) => ({ default: module.MeetRefView })),
  href: meetHref,
};

export default [meetKind] as readonly RefKindDef[];
