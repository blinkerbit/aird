// What a poll looks like to its reader (see aird/next/polls/records.py) and
// the arithmetic the screen does with it. Counts leave the reader's own votes
// out (`others`); the page adds its picks, so a vote shows at once.
//
// With the Planner (docs/planner-api.md §9) a poll has a kind: single or
// multiple choice, ranked (counted by instant runoff; `others` are first
// choices) or a time poll (options are slots, ticked like multiple choice). It
// may close by itself at a quorum, name its voters, and once closed it is
// decided, with a result. While a ranked poll is open, `liveResult` is the
// same count over the votes so far ("if it closed now").
export const SOURCE = 'polls';
export const ME = 'me';
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 50;
export const QUESTION_MAX = 500;
export const LABEL_MAX = 200;

export interface TagView {
  readonly id: number | null;
  readonly name: string;
  readonly label: string;
  readonly color: string;
}

export type PollKind = 'single' | 'multi' | 'ranked' | 'time';
export const POLL_KINDS: readonly PollKind[] = ['single', 'multi', 'ranked', 'time'];
export const QUORUM_MAX = 10000;

export interface PollOption {
  readonly id: string;
  readonly label: string;
  /** Votes for it by other people (on a ranked poll: their first choices). */
  readonly others: number;
  /** A time poll's slot (ISO instants); null on other kinds. */
  readonly startsAt?: string | null;
  readonly endsAt?: string | null;
  /** Who picked it (first choices on a ranked poll), only on polls that show who voted. */
  readonly voters?: readonly string[];
}

/** A closed poll's outcome: the winner, and each counting round (one for every kind but ranked). */
export interface PollResult {
  readonly winner: string | null;
  readonly rounds: readonly { readonly counts: Readonly<Record<string, number>>; readonly out: string | null }[];
  readonly decidedAt: string;
}

/**
 * A chat that gives people access to a poll (docs/chat-list-access-api.md):
 * the people in it when it was shared, or, with `follow`, whoever is in the
 * group now. The switch lives on the poll's chip in that chat.
 */
export interface PollChat {
  readonly conversationId: string;
  /** The chat's name as the viewer sees it; '' when the viewer isn't in it. */
  readonly title: string;
  /** An end-to-end group's name, sealed in `chat:<id>` (title is then "a group"); '' otherwise. */
  readonly sealedTitle: string;
  readonly kind: 'group' | 'dm';
  /** Accepted members; 0 when the viewer isn't in the chat. */
  readonly members: number;
  readonly follow: boolean;
  /** The people this chat added to the poll ([] with follow on). */
  readonly people: readonly string[];
  readonly canChange: boolean;
  /** The viewer is in this chat. */
  readonly mine: boolean;
}

/**
 * A group on a poll's people ("@@Family · 5 people"): a group chat, an access
 * tag or an organization group, whose members get the poll now and later.
 * `people` (the names) only for the group's own members; `state` 'paused'
 * when whoever added it has left it, 'gone' when it was deleted.
 */
export interface PeopleGroup {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly members: number;
  readonly state: 'ok' | 'paused' | 'gone';
  readonly people?: readonly string[];
}

export interface PollRecord {
  readonly id: string;
  readonly slug: string;
  readonly question: string;
  readonly organizer: string;
  readonly mine: boolean;
  readonly visibility: 'public' | 'private';
  readonly multi: boolean;
  readonly options: readonly PollOption[];
  /** Other people who voted. */
  readonly othersVoted: number;
  readonly myVotes: readonly string[];
  /** On a private poll: the people it is shared with (not the organizer), the chats' people included. */
  readonly people: readonly string[];
  /** Chats that give access. */
  readonly chats: readonly PollChat[];
  readonly tags: readonly TagView[];
  /** The organizer's own tags on it (empty for everyone else). */
  readonly tagIds: readonly number[];
  readonly closesAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly canEdit: boolean;
  readonly canShare: boolean;
  /** Groups on the poll's people, and the names excepted from them. */
  readonly groups: readonly PeopleGroup[];
  readonly except: readonly string[];
  /** Its space is end-to-end (e2ee flag only). */
  readonly e2e?: boolean;
  /** Its question and labels are sealed (shown opened). */
  readonly sealed?: boolean;
  /** End-to-end, but its question or a label is still readable on the server (its organizer's device seals it). */
  readonly plainLeft?: boolean;
  /** The Planner's (single or multi from `multi` when the server doesn't say). */
  readonly kind: PollKind;
  /** It closes when this many people have voted. */
  readonly quorum: number | null;
  readonly showVoters: boolean;
  /** The reader's ranking, best first (ranked polls). */
  readonly myRanking: readonly string[];
  readonly result: PollResult | null;
  /** An open ranked poll's count so far (its `decidedAt` is ''); null otherwise, and from servers that don't send it. */
  readonly liveResult: PollResult | null;
  /** Closed and counted. */
  readonly decided: boolean;
}

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

const iso = (value: unknown): string | null => (typeof value === 'string' && value && Number.isFinite(Date.parse(value)) ? value : null);

function kindOf(raw: Raw): PollKind {
  const kind = raw['kind'];
  if (POLL_KINDS.includes(kind as PollKind)) return kind as PollKind;
  return raw['multi'] === true ? 'multi' : 'single';
}

function optionOf(raw: Raw): PollOption {
  const startsAt = iso(raw['startsAt']);
  const endsAt = iso(raw['endsAt']);
  return {
    id: str(raw['id']),
    label: str(raw['label']),
    others: count(raw['others']),
    ...(startsAt && endsAt ? { startsAt, endsAt } : {}),
    ...(Array.isArray(raw['voters']) ? { voters: strings(raw['voters']) } : {}),
  };
}

/** The server's result, or null when it isn't one. */
export function resultOf(raw: unknown): PollResult | null {
  if (!isRaw(raw)) return null;
  const rounds = (Array.isArray(raw['rounds']) ? raw['rounds'] : []).filter(isRaw).map((round) => {
    const counts: Record<string, number> = {};
    if (isRaw(round['counts'])) for (const [id, value] of Object.entries(round['counts'])) counts[id] = count(value);
    return { counts, out: str(round['out']) || null };
  });
  return { winner: str(raw['winner']) || null, rounds, decidedAt: str(raw['decidedAt']) };
}

function tagOf(raw: Raw): TagView {
  return { id: typeof raw['id'] === 'number' ? raw['id'] : null, name: str(raw['name']), label: str(raw['label']), color: str(raw['color']) };
}

function chatOf(raw: Raw): PollChat[] {
  const conversationId = str(raw['conversationId']);
  if (!conversationId) return [];
  return [
    {
      conversationId,
      title: str(raw['title']),
      sealedTitle: str(raw['sealedTitle']),
      kind: raw['kind'] === 'group' ? 'group' : 'dm',
      members: count(raw['members']),
      follow: raw['follow'] === true,
      people: strings(raw['people']),
      canChange: raw['canChange'] === true,
      mine: raw['mine'] !== false,
    },
  ];
}

/** Groups on a people field, tolerant of missing or odd fields. */
export function groupsOf(raw: unknown): PeopleGroup[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRaw).flatMap((entry) => {
    const id = str(entry['id']);
    if (!id) return [];
    const state = entry['state'] === 'paused' || entry['state'] === 'gone' ? entry['state'] : 'ok';
    const people = Array.isArray(entry['people']) ? strings(entry['people']) : undefined;
    return [{ id, kind: str(entry['kind']), name: str(entry['name']), members: count(entry['members']), state, ...(people ? { people } : {}) }];
  });
}

/** The people invited one by one: everyone it's shared with but the people chats added. */
export function soloPeople(poll: Pick<PollRecord, 'people' | 'chats'>): string[] {
  const viaChat = new Set(poll.chats.flatMap((chat) => chat.people.map((name) => name.toLowerCase())));
  return poll.people.filter((name) => !viaChat.has(name.toLowerCase()));
}

/** Everyone who can open a private poll, as far as the reader can tell. */
export function pollPeople(poll: PollRecord): string[] {
  const out = new Map<string, string>();
  const add = (name: string) => {
    if (name && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), name);
  };
  add(poll.organizer);
  for (const name of poll.people) add(name);
  const except = new Set(poll.except.map((name) => name.toLowerCase()));
  for (const group of poll.groups) {
    if (group.state !== 'ok') continue;
    for (const name of group.people ?? []) if (!except.has(name.toLowerCase())) add(name);
  }
  return [...out.values()];
}

/** A record from the engine (or a pending create) as a poll; tolerant of missing fields. */
export function toPoll(raw: Raw): PollRecord {
  const options = Array.isArray(raw['options']) ? raw['options'].filter(isRaw) : [];
  return {
    id: str(raw['id']),
    slug: str(raw['slug']),
    question: str(raw['question']),
    organizer: str(raw['organizer']),
    mine: raw['mine'] !== false,
    visibility: raw['visibility'] === 'private' ? 'private' : 'public',
    multi: raw['multi'] === true,
    options: options.map(optionOf),
    othersVoted: count(raw['othersVoted']),
    myVotes: strings(raw['myVotes']),
    people: strings(raw['people']),
    chats: Array.isArray(raw['chats']) ? raw['chats'].filter(isRaw).flatMap(chatOf) : [],
    tags: Array.isArray(raw['tags']) ? raw['tags'].filter(isRaw).map(tagOf) : [],
    tagIds: Array.isArray(raw['tagIds']) ? raw['tagIds'].filter((entry): entry is number => typeof entry === 'number') : [],
    closesAt: str(raw['closesAt']) || null,
    createdAt: str(raw['createdAt']),
    updatedAt: str(raw['updatedAt']),
    canEdit: raw['canEdit'] !== false,
    canShare: raw['canShare'] !== false,
    groups: groupsOf(raw['groups']),
    except: strings(raw['except']),
    e2e: raw['e2e'] === true,
    sealed: raw['sealed'] === true,
    plainLeft: raw['plainLeft'] === true,
    kind: kindOf(raw),
    quorum: count(raw['quorum']) || null,
    showVoters: raw['showVoters'] === true,
    myRanking: strings(raw['myRanking']),
    result: resultOf(raw['result']),
    liveResult: resultOf(raw['liveResult']),
    decided: raw['decided'] === true,
  };
}

/** Milliseconds of an ISO time, or null. */
export function ms(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

export function isClosed(poll: PollRecord, now = Date.now()): boolean {
  const at = ms(poll.closesAt);
  return at !== null && at <= now;
}

export interface Tally {
  readonly option: PollOption;
  readonly votes: number;
  readonly mine: boolean;
  /** Share of the people who voted, 0..1. */
  readonly share: number;
  /** It has the most votes (ties included) and someone voted. */
  readonly leading: boolean;
}

export interface Tallies {
  readonly rows: readonly Tally[];
  /** People who voted, the reader included. */
  readonly voters: number;
}

/** Each option's votes with the reader's picks in `picks` (default: theirs as stored). */
export function tally(poll: PollRecord, picks: readonly string[] = poll.myVotes): Tallies {
  const chosen = new Set(picks);
  const voters = poll.othersVoted + (chosen.size ? 1 : 0);
  const counts = poll.options.map((option) => option.others + (chosen.has(option.id) ? 1 : 0));
  const top = Math.max(0, ...counts);
  return {
    voters,
    rows: poll.options.map((option, index) => {
      const votes = counts[index] ?? 0;
      return { option, votes, mine: chosen.has(option.id), share: voters ? votes / voters : 0, leading: top > 0 && votes === top };
    }),
  };
}

/** Open, and the reader hasn't voted. */
export function needsVote(poll: PollRecord, now = Date.now()): boolean {
  return !isClosed(poll, now) && poll.myVotes.length === 0;
}

/** More than one pick in a vote: multiple choice, and a time poll's slots. */
export function picksMany(poll: Pick<PollRecord, 'multi' | 'kind'>): boolean {
  return poll.multi || poll.kind === 'multi' || poll.kind === 'time';
}

/** The reader's picks after choosing `optionId`: single choice moves the vote, multiple choice toggles it. */
export function pick(poll: PollRecord, current: readonly string[], optionId: string): string[] {
  if (!picksMany(poll)) return current.length === 1 && current[0] === optionId ? [] : [optionId];
  const next = new Set(current);
  if (next.has(optionId)) next.delete(optionId);
  else next.add(optionId);
  // In the poll's order.
  return poll.options.map((option) => option.id).filter((id) => next.has(id));
}

// ---- ranked polls ------------------------------------------------------------------

/** The reader's ranking as stored (an old app's single pick counts as a one-option ranking). */
export function storedRanking(poll: PollRecord): readonly string[] {
  const known = new Set(poll.options.map((option) => option.id));
  const ranking = poll.myRanking.length ? poll.myRanking : poll.myVotes;
  return ranking.filter((id) => known.has(id));
}

/** Every option in the reader's order: the ranked ones first, then the rest as the poll lists them. */
export function fullOrder(poll: PollRecord, ranking: readonly string[]): string[] {
  const ranked = new Set(ranking);
  return [...ranking, ...poll.options.map((option) => option.id).filter((id) => !ranked.has(id))];
}

/** `order` with the entry at `from` moved to `to`. */
export function moved<T>(order: readonly T[], from: number, to: number): T[] {
  const next = [...order];
  const [item] = next.splice(from, 1);
  if (item === undefined) return next;
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}

export const sameOrder = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, index) => b[index] === id);

// ---- quorum, result, slots ---------------------------------------------------------

/** People still to vote before the poll closes at its quorum (null: no quorum). */
export function quorumLeft(poll: PollRecord, voters: number): number | null {
  return poll.quorum === null ? null : Math.max(0, poll.quorum - voters);
}

/** The winning option, once decided. */
export function winnerOf(poll: PollRecord): PollOption | null {
  const winner = poll.result?.winner;
  return winner ? (poll.options.find((option) => option.id === winner) ?? null) : null;
}

/** The winner when it has more votes than every other option in the last round; null for a tie or no votes. */
export function clearWinner(poll: PollRecord): PollOption | null {
  const winner = winnerOf(poll);
  const last = poll.result?.rounds.at(-1);
  if (!winner || !last) return null;
  const most = last.counts[winner.id] ?? 0;
  return most > 0 && Object.entries(last.counts).every(([id, votes]) => id === winner.id || votes < most) ? winner : null;
}

/** An open ranked poll's leader so far, with the rounds that got there; null when nobody has voted. */
export function liveLeader(poll: PollRecord): { readonly option: PollOption; readonly rounds: PollResult['rounds'] } | null {
  const live = poll.kind === 'ranked' ? poll.liveResult : null;
  const option = live?.winner ? poll.options.find((entry) => entry.id === live.winner) : undefined;
  return live && option && live.rounds.length ? { option, rounds: live.rounds } : null;
}

/** A slot's start and end in milliseconds, or null when the option isn't a slot. */
export function slotOf(option: PollOption): { readonly start: number; readonly end: number } | null {
  const start = ms(option.startsAt);
  const end = ms(option.endsAt);
  return start !== null && end !== null && end > start ? { start, end } : null;
}

/** "Thu 17 Dec, 10:00–11:00" (with the date again when it ends another day). */
export function slotText(option: PollOption, locale?: string, timeZone?: string): string {
  const slot = slotOf(option);
  if (!slot) return option.label;
  const day = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone });
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone });
  const sameDay = day.format(slot.start) === day.format(slot.end - 1);
  const end = sameDay ? time.format(slot.end) : `${day.format(slot.end)}, ${time.format(slot.end)}`;
  return `${day.format(slot.start)}, ${time.format(slot.start)}–${end}`;
}

/** What an option says: a slot's time (and its label, if any), or the label. */
export function optionText(option: PollOption, locale?: string, timeZone?: string): string {
  if (!slotOf(option)) return option.label;
  const when = slotText(option, locale, timeZone);
  return option.label ? `${when} · ${option.label}` : when;
}

export function pollMatches(poll: PollRecord, text: string): boolean {
  const needle = text.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [poll.question, poll.slug, poll.organizer, ...poll.options.map((option) => option.label)].some((value) => value.toLocaleLowerCase().includes(needle));
}

/** A fresh option id: the page names new options, so an edit can keep the others' votes. */
export function newOptionId(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi.randomUUID === 'function') return cryptoApi.randomUUID();
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** "where-to-eat": a short name from the question (the server adds a suffix). */
export function slugFrom(question: string): string {
  let slug = question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('-').slice(0, 28);
  while (slug.endsWith('-')) slug = slug.slice(0, -1);
  return slug;
}

const MARKER = /^(?:[-*•]|\d{1,3}[.)]|\[[ xX]?\])(?=\s)/;

/** Option texts from pasted text: one per line, list markers dropped. */
export function linesOf(text: string): string[] {
  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      const marker = MARKER.exec(trimmed);
      return (marker ? trimmed.slice(marker[0].length) : trimmed).trim();
    })
    .filter(Boolean);
}
