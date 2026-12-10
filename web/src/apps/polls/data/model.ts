// What a poll looks like to its reader (see aird/next/polls/records.py) and
// the arithmetic the screen does with it. Counts leave the reader's own votes
// out (`others`); the page adds its picks, so a vote shows at once.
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

export interface PollOption {
  readonly id: string;
  readonly label: string;
  /** Votes for it by other people. */
  readonly others: number;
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
  /** On a private poll: the people it is shared with (not the organizer). */
  readonly people: readonly string[];
  readonly tags: readonly TagView[];
  /** The organizer's own tags on it (empty for everyone else). */
  readonly tagIds: readonly number[];
  readonly closesAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly canEdit: boolean;
  readonly canShare: boolean;
}

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);

function tagOf(raw: Raw): TagView {
  return { id: typeof raw['id'] === 'number' ? raw['id'] : null, name: str(raw['name']), label: str(raw['label']), color: str(raw['color']) };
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
    options: options.map((option) => ({ id: str(option['id']), label: str(option['label']), others: count(option['others']) })),
    othersVoted: count(raw['othersVoted']),
    myVotes: strings(raw['myVotes']),
    people: strings(raw['people']),
    tags: Array.isArray(raw['tags']) ? raw['tags'].filter(isRaw).map(tagOf) : [],
    tagIds: Array.isArray(raw['tagIds']) ? raw['tagIds'].filter((entry): entry is number => typeof entry === 'number') : [],
    closesAt: str(raw['closesAt']) || null,
    createdAt: str(raw['createdAt']),
    updatedAt: str(raw['updatedAt']),
    canEdit: raw['canEdit'] !== false,
    canShare: raw['canShare'] !== false,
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

/** The reader's picks after choosing `optionId`: single choice moves the vote, multiple choice toggles it. */
export function pick(poll: PollRecord, current: readonly string[], optionId: string): string[] {
  if (!poll.multi) return current.length === 1 && current[0] === optionId ? [] : [optionId];
  const next = new Set(current);
  if (next.has(optionId)) next.delete(optionId);
  else next.add(optionId);
  // In the poll's order.
  return poll.options.map((option) => option.id).filter((id) => next.has(id));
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
