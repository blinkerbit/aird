// End-to-end chats in this device's search (docs/build-notes/e2ee-builders.md "Search"):
// the server can't search sealed messages, so every message opened here goes
// into lib/e2ee's on-device index (kind 'chat', url /chat?c=…&m=…), and a
// gentle background walk opens older history of end-to-end chats a page at a
// time, pausing while the tab is hidden and remembering how far it got.
import { readStored, writeStored } from '@lib/storage';
import { bodyText } from '../data/format';
import type { Message } from '../data/types';
import { chatSpace } from './state';

export const SEARCH_KIND = 'chat';
/** Text kept per message in the index. */
const MAX_TEXT = 4000;
/** Between pages of the background walk. */
const STEP_MS = 4000;
const PAGE = 50;
/** Pages walked per chat in one page load at most. */
const PAGES_PER_RUN = 40;
const WALKED = 'aird.chat.e2ee.walked';

/** Put one opened message in this device's search. Never throws. */
export function feedSearch(m: Message, text: string, title: string): void {
  const words = bodyText(text).slice(0, MAX_TEXT);
  if (!words) return;
  void import('./lib')
    .then(({ loadLib }) => loadLib())
    .then((lib) =>
      lib.search.put({
        id: `chat:${m.id}`,
        space: chatSpace(m.conversation_id),
        kind: SEARCH_KIND,
        ...(title ? { title } : {}),
        text: words,
        at: Date.parse(m.created_at) || Date.now(),
        url: `/chat?c=${encodeURIComponent(m.conversation_id)}&m=${encodeURIComponent(m.id)}`,
      }),
    )
    .catch(() => undefined);
}

/** A deleted message leaves search too. */
export function dropFromSearch(messageId: string): void {
  void import('./lib')
    .then(({ loadLib }) => loadLib())
    .then((lib) => lib.search.remove(`chat:${messageId}`))
    .catch(() => undefined);
}

/** A chat I left or deleted leaves search. */
export function dropChatFromSearch(conversationId: string): void {
  void import('./lib')
    .then(({ loadLib }) => loadLib())
    .then((lib) => lib.search.removeSpace(chatSpace(conversationId)))
    .catch(() => undefined);
}

type Walked = Record<string, { readonly before: string; readonly done: boolean }>;

function walked(): Walked {
  return readStored<Walked>(WALKED, 'local') ?? {};
}

function noteWalked(conversationId: string, before: string, done: boolean): void {
  writeStored(WALKED, { ...walked(), [conversationId]: { before, done } }, 'local');
}

export interface WalkDeps {
  /** One page of a chat's messages before `before` (oldest first), as the chat API answers. */
  readonly page: (conversationId: string, before: string | null) => Promise<readonly Message[]>;
  /** Open and index these messages (the decrypt path does both). */
  readonly open: (conversationId: string, list: readonly Message[]) => Promise<void>;
  readonly hidden?: () => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function whileHidden(deps: WalkDeps, signal: AbortSignal): Promise<void> {
  const hidden = deps.hidden ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  while (hidden() && !signal.aborted) await (deps.sleep ?? pause)(STEP_MS);
}

/** One page of one chat: false when the chat is done (or can't be read now). */
async function walkPage(conversationId: string, before: string | null, deps: WalkDeps): Promise<string | null> {
  let list: readonly Message[];
  try {
    list = await deps.page(conversationId, before);
  } catch {
    return null;
  }
  if (!list.length) {
    noteWalked(conversationId, before ?? '', true);
    return null;
  }
  await deps.open(conversationId, list).catch(() => undefined);
  const oldest = list[0]!.id;
  const last = list.length < PAGE;
  noteWalked(conversationId, oldest, last);
  return last ? null : oldest;
}

async function walkOne(conversationId: string, deps: WalkDeps, signal: AbortSignal): Promise<void> {
  const known = walked()[conversationId];
  if (known?.done) return;
  let before: string | null = known?.before || null;
  for (let pages = 0; pages < PAGES_PER_RUN && !signal.aborted; pages++) {
    await whileHidden(deps, signal);
    if (signal.aborted) return;
    before = await walkPage(conversationId, before, deps);
    if (!before) return;
    await (deps.sleep ?? pause)(STEP_MS);
  }
}

/**
 * Walk older history of these end-to-end chats into search, one page every
 * few seconds, pausing while the tab is hidden; resumes where it stopped.
 */
export async function walkHistory(conversationIds: readonly string[], deps: WalkDeps, signal: AbortSignal): Promise<void> {
  for (const conversationId of conversationIds) {
    if (signal.aborted) return;
    await walkOne(conversationId, deps, signal);
  }
}

/** Tests. */
export function forgetWalked(): void {
  writeStored(WALKED, {}, 'local');
}
