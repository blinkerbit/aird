// References: one sign per kind, a chip, a peek, then the full view
// (docs/references-api.md §5; the product plan is docs/references-plan.md).
// Each section describes the kinds it owns with a RefKindDef, returned from its
// manifest's lazy `refs` hook; the shared pieces in lib/refs and kit/ref do
// the rest (tokens, suggestions, chips, peeks, the large viewer, mail links).
import type { ComponentType } from 'preact';
import type { IconName, MessageKey } from './ui';
import type { EntityRef, PersonRef } from './wire.generated';

export type RefKind = 'person' | 'group' | 'tag' | 'list' | 'line' | 'poll' | 'meet' | 'mail' | 'event' | 'file' | 'contact';

/** The sign that starts each kind's token (§1). `line` shares `$$` with lists, `contact` shares `@` with people. */
export const SIGNS: Readonly<Record<RefKind, string>> = {
  person: '@',
  group: '@@',
  tag: '#',
  list: '$$',
  line: '$$',
  poll: '%%',
  meet: '//',
  mail: '>>',
  event: '!!',
  file: '~/',
  contact: '@',
};

/** The word for each kind: the typing prefix ('list:'), and the /r/<word>/<name> link's first part. */
export const WORDS: Readonly<Record<RefKind, string>> = {
  person: 'person',
  group: 'group',
  tag: 'tag',
  list: 'list',
  line: 'line',
  poll: 'poll',
  meet: 'meet',
  mail: 'mail',
  event: 'event',
  file: 'file',
  contact: 'contact',
};

export interface RefToken {
  readonly kind: RefKind;
  readonly name: string;
}

/** What the server says about a token for the person looking (POST /api/refs/resolve). */
export interface ResolvedRef extends RefToken {
  /** 'hidden' is both "no such item" and "you can't open it", on purpose. */
  readonly state: 'ok' | 'gone' | 'hidden';
  readonly canOpen: boolean;
  readonly title: string;
  readonly owner?: string;
  readonly entity?: EntityRef;
  /** What a chip shows live: list {done, total}, poll {closed}, meet {live}, event {start, moved?}. */
  readonly live?: Readonly<Record<string, unknown>>;
  /** Set when the person opens a personal item through a shared read-only copy (GET /api/refs/shares/<id>). */
  readonly shareId?: string;
  /** Beyond the contract, as the server sends them: */
  /** An old sign's fallback answered ('@name' was a contact): `kind` is what it resolved to, `via` the kind asked for. */
  readonly via?: RefKind;
  /** Hidden because that section is off for the viewer: 'lists', 'polls' or 'meet' (says nothing about the item). */
  readonly off?: string;
  /**
   * End to end (the e2ee flag): `title` is sealed (`e2e1.…`) and opens on the
   * device in this space and field (kit/ref openedText / withOpenedTitle).
   */
  readonly space?: string;
  readonly field?: string;
}

/** One suggestion, from a kind's search. */
export interface RefOption {
  readonly kind: RefKind;
  readonly id: string;
  readonly accountId?: string;
  readonly title: string;
  /** Tells two items apart: a username or address for people, a folder, a date. */
  readonly subtitle?: string;
  readonly icon?: IconName;
  readonly avatar?: PersonRef;
  /** A known short name or username. */
  readonly name?: string;
  /** Mail, events and files: the person's own, shared only when they say so. */
  readonly personal?: boolean;
}

export interface RefPeekProps {
  readonly item: ResolvedRef;
  readonly onOpenLarge: () => void;
  /** Shown in the small card (true) or as the /r/ page's body (false). */
  readonly compact?: boolean;
}

export interface RefViewProps {
  readonly item: ResolvedRef;
  readonly onClose: () => void;
}

/** What a kind may offer under "Moved or deleted" (Files: "Find by name"). */
export interface RefGoneProps {
  readonly token: RefToken;
  readonly item: ResolvedRef;
}

export interface RefKindDef {
  readonly kind: RefKind;
  readonly icon: IconName;
  /** The kind's name, for example 'lists.ref.kind' → "List". */
  readonly label: MessageKey;
  /** Items for the suggestions. An empty `text` asks for recent ones. Must stop when `signal` aborts. */
  search(text: string, opts: { limit: number; signal: AbortSignal }): Promise<readonly RefOption[]>;
  /** Short name for a picked option (registry mint for personal kinds; the slug/username otherwise). */
  name(option: RefOption): Promise<string>;
  peek: () => Promise<{ default: ComponentType<RefPeekProps> }>;
  view?: () => Promise<{ default: ComponentType<RefViewProps> }>;
  /** Shown under the "deleted" notice, if the kind can offer something there. */
  gone?: () => Promise<{ default: ComponentType<RefGoneProps> }>;
  /** Where "Go to ‹section›" leads, inside the app. */
  href(item: ResolvedRef): string;
}

// ── Beyond §5's list: the shapes of the access questions (§5 "Access questions") ──

/**
 * Optional extras a section's RefKindDef may carry, read by the access
 * questions after a pick:
 *
 *   const lists: RefKindDef & RefKindExtras = { kind: 'list', …, share: (option, people) => addPeople(option.id, people) };
 */
export interface RefKindExtras {
  /** Of these people, those who can't open the item yet; the question is asked only when there are some. */
  needsAccess?(option: RefOption, people: readonly string[]): Promise<readonly string[]>;
  /** Give these people access to a list, poll or meeting the way sharing does today ("Give people here access?"). */
  share?(option: RefOption, people: readonly string[]): Promise<void>;
  /** The read-only copy for "Let people here see it?" (POST /api/refs/shares `snapshot`). */
  snapshot?(option: RefOption): Promise<unknown>;
  /** Files for that copy, if any (POST /api/refs/shares `files`). */
  shareFiles?(option: RefOption): Promise<readonly unknown[]>;
}

/** Where references are being written: a chat, a list line, a poll, a mail, an event. */
export interface RefPlace {
  /** An EntityKind: 'chat.conversation', 'lists.item', 'polls.poll', 'mail.email', 'calendar.event'. */
  readonly kind: string;
  readonly id: string;
  /** Already translated or user content; shown in the questions. */
  readonly title?: string;
  /**
   * The key space its content is sealed in, when the id alone doesn't say
   * (a list line: `list:<listId>`). Chats, lists, polls and meetings are
   * worked out from kind and id. A copy shared there is sealed when it's end to end.
   */
  readonly space?: string;
  /** Usernames who can see the place (the writer may be among them). */
  people(): readonly string[];
  /** Whether the writer may share this item with them; absent means yes for their own items. */
  canShare?(option: RefOption): boolean;
  /**
   * Take the answer yourself instead of acting now (a mail draft shares only
   * once sent: call shareRef() from '@lib/refs/api' then).
   */
  onAnswer?(answer: RefAccessAnswer): void;
}

export interface RefAccessAnswer {
  readonly question: 'access' | 'share';
  readonly option: RefOption;
  readonly token: RefToken;
  readonly people: readonly string[];
  readonly yes: boolean;
}
