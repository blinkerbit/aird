// References to polls: '%%lunch-friday'. The suggestions (recent polls for
// '%%' alone, else by question or short name), the peek (the question, the
// results with their bars, and voting right there) and the large view (the
// poll as in Polls), and "Give people here access?" for people where the
// reference is written who can't open a private poll (asked only of its
// organizer, the one person who may add people to it). Chips stay current
// through the server's 'refs' frames (a poll closing or reopening, its
// question changing); Polls' own frames only make the suggestions ask again.
import type { RefKindDef, RefKindExtras, RefOption, ResolvedRef } from '@contracts/refs';
import { getEngine } from '@engine';
import { chatSocket } from '@lib/legacy/chat/socket';
import { invalidateRefs } from '@lib/refs';
import type { PollRecord } from './data/model';
import { isClosed, pollPeople, soloPeople, toPoll } from './data/model';
import { looksSealed, openNow, pollSpace, QUESTION_FIELD } from './e2ee/sealed';

const BASE = '/api/next/polls';
/** Polls asked for once are kept this long, so typing doesn't ask again for every letter. */
const POLLS_TTL_MS = 20_000;

type Def = RefKindDef & RefKindExtras;
type RawPoll = Readonly<Record<string, unknown>>;

let cached: { readonly at: number; readonly polls: Promise<readonly PollRecord[]> } | null = null;

/** The reader's polls, as the server orders them (newest first). */
function myPolls(signal?: AbortSignal): Promise<readonly PollRecord[]> {
  const now = Date.now();
  if (cached && now - cached.at < POLLS_TTL_MS) return cached.polls;
  const polls = getEngine()
    .http.post<{ list?: readonly RawPoll[] }>(`${BASE}/get`, { type: 'Poll', account: 'me', ids: null }, signal ? { signal } : {})
    .then((reply) => (reply.list ?? []).map(toPoll));
  cached = { at: now, polls };
  polls.catch(() => {
    if (cached?.polls === polls) cached = null;
  });
  return polls;
}

/** Forget what was asked (a poll changed, or tests). */
export function forgetPolls(): void {
  cached = null;
}

async function onePoll(id: string): Promise<PollRecord | null> {
  const reply = await getEngine().http.post<{ list?: readonly RawPoll[] }>(`${BASE}/get`, { type: 'Poll', account: 'me', ids: [id] });
  const raw = reply.list?.[0];
  return raw ? toPoll(raw) : null;
}

const SIGN = '%%';

export function pollOption(poll: PollRecord, now = Date.now()): RefOption {
  const who = poll.mine ? '' : poll.organizer;
  const state = isClosed(poll, now) ? 'closed' : '';
  const subtitle = [poll.slug ? SIGN + poll.slug : '', who, state].filter(Boolean).join(' · ');
  return {
    kind: 'poll',
    id: poll.id,
    title: poll.question,
    icon: 'vote',
    ...(subtitle ? { subtitle } : {}),
    ...(poll.slug ? { name: poll.slug.toLowerCase() } : {}),
  };
}

/** End-to-end polls' questions opened on this device ('🔒' when it can't), so they are found and shown by their words. */
function opened(polls: readonly PollRecord[]): Promise<PollRecord[]> {
  return Promise.all(polls.map(async (poll) => (looksSealed(poll.question) ? { ...poll, question: await openNow(pollSpace(poll.id), QUESTION_FIELD, poll.question) } : poll)));
}

export async function searchPolls(text: string, limit: number, signal?: AbortSignal): Promise<readonly RefOption[]> {
  const wanted = text.trim().toLowerCase();
  const polls = await opened(await myPolls(signal));
  const found = wanted ? polls.filter((poll) => poll.question.toLowerCase().includes(wanted) || poll.slug.toLowerCase().startsWith(wanted)) : polls;
  // Only polls with a short name can be written as a reference.
  return found
    .filter((poll) => poll.slug)
    .slice(0, limit)
    .map((poll) => pollOption(poll));
}

/** Of `people`, those who can't open the poll yet; none unless you may add people (the organizer of a private poll). */
export async function pollNeedsAccess(option: RefOption, people: readonly string[]): Promise<readonly string[]> {
  const poll = await onePoll(option.id);
  if (!poll?.canShare || !poll.mine || poll.visibility === 'public') return [];
  const can = new Set(pollPeople(poll).map((name) => name.toLowerCase()));
  return people.filter((name) => !can.has(name.toLowerCase()));
}

/** "Give people here access?" → yes: they're added to the poll's people, as sharing does. */
export async function sharePoll(option: RefOption, people: readonly string[]): Promise<void> {
  const poll = await onePoll(option.id);
  if (!poll || !people.length) return;
  const have = soloPeople(poll);
  const next = [...have, ...people.filter((name) => !have.some((known) => known.toLowerCase() === name.toLowerCase()))];
  await getEngine().change({ source: 'polls', account: 'me', type: 'Poll', update: { [poll.id]: { people: next } }, label: 'share' }).done;
  cached = null;
  invalidateRefs('poll');
}

export function pollHref(item: ResolvedRef): string {
  return item.entity?.url ?? (item.entity?.id ? `/polls?id=${encodeURIComponent(item.entity.id)}` : '/polls');
}

const poll: Def = {
  kind: 'poll',
  icon: 'vote',
  label: 'core.refs.kind.poll',
  search: (text, { limit, signal }) => searchPolls(text, limit, signal),
  name: (option) => Promise.resolve(option.name ?? ''),
  peek: () => import('./ui/PollRefPeek').then((module) => ({ default: module.PollRefPeek })),
  view: () => import('./ui/PollRefPeek').then((module) => ({ default: module.PollRefView })),
  href: pollHref,
  needsAccess: pollNeedsAccess,
  share: sharePoll,
};

let following = false;

/** Polls' own live frames: the polls the suggestions offer are asked for again (chips follow the 'refs' frames). */
export function followPolls(): void {
  if (following) return;
  following = true;
  chatSocket().subscribe((frame) => {
    if (frame.type === 'chat_ws_open' || (frame.type === 'live_state' && frame['topic'] === 'polls')) cached = null;
  });
}

followPolls();

const defs: readonly Def[] = [poll];
export default defs;
