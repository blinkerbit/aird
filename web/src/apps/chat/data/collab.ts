// Lists, polls and meetings in chat. References use the new signs: `$$name`
// (list), `%%name` (poll), `//name` (meeting); they become chips (rich-text.tsx)
// and are linked to the conversation when the message is sent, which gives the
// chat's people access, as before. Old messages keep working: `#name` and
// `$$name` resolve on the server as a tag, else the list, and a list, else the
// poll; the old explicit forms (`#list:x`, `$$poll:x`, `//meet:x`) still show
// as buttons that open the item (triggerFromToken, resolveToken).
import { actionContext, ensureAction } from '@actions';
import type { RefToken } from '@contracts/refs';
import type { EntityKind, EntityRef } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { dismissToast, toast, toasts } from '@kit/toast';
import { findTokens, refKey } from '@lib/refs/parse';
import { t } from '@shell';
import { refText } from './format';
import { changeAccess, upsertRef } from './refs';
import { e2eeFlag, isE2EChat, keysState } from '../e2ee/state';
import { conversation } from './store';
import type { ChatRef } from './types';

export type CollabKind = 'list' | 'poll' | 'meet';
export type Sigil = '#' | '$$' | '//';

export const SIGILS: Readonly<Record<Sigil, CollabKind>> = { '#': 'list', $$: 'poll', '//': 'meet' };

export interface CollabTrigger {
  readonly sigil: Sigil;
  readonly kind: CollabKind;
  /** Lower-cased name after the sigil (and prefix). */
  readonly query: string;
  /** The word as typed. */
  readonly token: string;
  /** Typed with a list:/poll:/meet: prefix. */
  readonly explicit: boolean;
}

export interface CollabItem {
  readonly id: string;
  readonly kind: CollabKind;
  readonly title: string;
  readonly token: string;
  readonly slug?: string;
  readonly may_share?: boolean;
}

function sigilOf(word: string): Sigil | null {
  if (word.startsWith('$$')) return '$$';
  if (word.startsWith('//')) return '//';
  if (word.startsWith('#')) return '#';
  return null;
}

function isName(text: string): boolean {
  for (const ch of text) {
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '-';
    if (!ok) return false;
  }
  return true;
}

function isDigits(text: string): boolean {
  return text !== '' && [...text].every((ch) => ch >= '0' && ch <= '9');
}

/** The trigger a word makes, if any (an empty query still triggers, to list items). */
export function triggerFromToken(word: string): CollabTrigger | null {
  const sigil = sigilOf(word);
  if (!sigil) return null;
  let query = word.slice(sigil.length);
  const colon = query.indexOf(':');
  let explicit = false;
  if (colon > 0 && ['list', 'poll', 'meet'].includes(query.slice(0, colon).toLowerCase())) {
    query = query.slice(colon + 1);
    explicit = true;
  }
  if (!isName(query)) return null;
  if (sigil === '#' && isDigits(query)) return null;
  return { sigil, kind: SIGILS[sigil], query: query.toLowerCase(), token: word, explicit };
}

function trimPunctuation(word: string): string {
  let end = word.length;
  while (end > 0 && '.,!?;:'.includes(word.charAt(end - 1))) end -= 1;
  return word.slice(0, end);
}

/** The old explicit forms in a text (`#list:x`, `$$poll:x`, `//meet:x`): still linked when sent. */
export function mentionTokens(text: string): CollabTrigger[] {
  const found: CollabTrigger[] = [];
  for (const part of String(text || '').split(/\s+/)) {
    const trig = triggerFromToken(trimPunctuation(part));
    if (!trig?.query || !trig.explicit) continue;
    found.push(trig);
  }
  return found;
}

const LINKED_KINDS = new Set(['list', 'poll', 'meet']);

/**
 * The lists, polls and meetings a message links to its chat when sent: its
 * `$$list`, `%%poll` and `//meeting` references (a `$$list/line` links its
 * list only when asked, see Thread's access answers), and the old explicit forms.
 * Once each.
 */
export function linkTargets(body: string, skip: ReadonlySet<string> = new Set()): { kind: CollabKind; slug: string }[] {
  const text = refText(body);
  const out = new Map<string, { kind: CollabKind; slug: string }>();
  for (const token of findTokens(text)) {
    if (!LINKED_KINDS.has(token.kind) || skip.has(refKey(token))) continue;
    out.set(`${token.kind}:${token.name}`, { kind: token.kind as CollabKind, slug: token.name });
  }
  for (const trig of mentionTokens(text.replace(/`[^`\n]+`/g, ' '))) out.set(`${trig.kind}:${trig.query}`, { kind: trig.kind, slug: trig.query });
  return [...out.values()];
}

/** Link one list, poll or meeting to the conversation by its name. Returns the ref, or null when it can't be. */
export async function linkToken(convId: string, kind: CollabKind, slug: string): Promise<ChatRef | null> {
  try {
    const data = await getEngine().http.post<{ ref?: ChatRef }>(`/api/chat/conversations/${encodeURIComponent(convId)}/refs`, { kind, slug });
    if (data.ref) upsertRef(convId, data.ref);
    return data.ref ?? null;
  } catch {
    // Not every name is an item you may share.
    return null;
  }
}

/**
 * Link the message's lists, polls and meetings to the conversation (unknown or
 * private names stay text). `skip` holds refKeys the writer said no to
 * ("Give people here access?" → No).
 */
export async function linkMentionTokens(convId: string, body: string, skip: ReadonlySet<string> = new Set()): Promise<void> {
  for (const target of linkTargets(body, skip)) await linkToken(convId, target.kind, target.slug);
}

const NEW_SIGN: Readonly<Record<string, string>> = { list: '$$', poll: '%%', meet: '//' };

/** The reference a linked item goes into text as ($$list, %%poll, //meeting); the old sign for an older server. */
export function refTokenOf(ref: Pick<ChatRef, 'kind' | 'slug' | 'token' | 'ref_token'>): string {
  if (ref.ref_token) return ref.ref_token;
  const slug = (ref.slug ?? '').toLowerCase();
  if (!slug) return ref.token ?? '';
  return `${NEW_SIGN[ref.kind] ?? '$$'}${slug}`;
}

/** A linked item as a reference token, or null. */
export function refOf(ref: Pick<ChatRef, 'kind' | 'slug' | 'token' | 'ref_token'>): RefToken | null {
  const text = refTokenOf(ref);
  const found = findTokens(text)[0];
  return found && found.start === 0 && found.end === text.length ? { kind: found.kind, name: found.name } : null;
}

export async function collabSuggest(kind: CollabKind, query: string, signal?: AbortSignal): Promise<CollabItem[]> {
  const data = await getEngine().http.get<{ items?: CollabItem[] }>('/api/chat/collab-suggest', {
    query: { kind, q: query },
    ...(signal ? { signal } : {}),
  });
  return data.items ?? [];
}

/** Where an item lives in its own section. */
export function collabHref(kind: string, id: string, slug?: string): string {
  if (kind === 'poll') return `/polls#${encodeURIComponent(id)}`;
  if (kind === 'list') return `/lists?id=${encodeURIComponent(id)}`;
  return slug ? `/meet/${encodeURIComponent(slug)}` : `/meet?id=${encodeURIComponent(id)}`;
}

/** Open the item a token names (looked up by its name). */
export async function resolveToken(token: string): Promise<string | null> {
  const trig = triggerFromToken(token.trim());
  if (!trig?.query) return null;
  const items = await collabSuggest(trig.kind, trig.query);
  const item = items.find((row) => (row.slug ?? '').toLowerCase() === trig.query);
  return item ? collabHref(item.kind, item.id, item.slug) : null;
}

const refsUrl = (convId: string) => `/api/chat/conversations/${encodeURIComponent(convId)}/refs`;

/** Accepted people in a conversation the page knows, or null. */
function peopleHere(convId: string): number | null {
  const found = conversation(convId);
  return found ? found.members.filter((member) => member.accepted !== 0).length : null;
}

/** Let the group carry the access to an item just made here (the toast's button). */
async function followFromToast(convId: string, kind: CollabKind, id: string): Promise<void> {
  try {
    await changeAccess(convId, kind, id, { follow: true });
    toast({ message: t('chat.access.followed'), tone: 'success', timeoutMs: 3000 });
  } catch {
    toast({ message: t('chat.access.failed'), tone: 'error' });
  }
}

/**
 * After a list or poll made here is linked: in a group, say who it's shared
 * with and offer to include people who join later. Nothing in a direct chat.
 */
function sharedHere(convId: string, kind: CollabKind, id: string, ref: ChatRef | undefined): void {
  if (ref) upsertRef(convId, ref);
  const group = ref?.group ?? conversation(convId)?.kind === 'group';
  if (!group || ref?.access === 'public' || ref?.follow === true || ref?.canChange === false) return;
  const count = ref?.members || peopleHere(convId);
  const already = new Set(toasts.value.map((item) => item.id));
  // The composer says "Shared in this chat." as soon as this returns. In a
  // group this toast says more, so it takes that one's place: one toast, not two.
  setTimeout(() => {
    const plain = t('chat.composer.shared');
    for (const item of toasts.value) if (!already.has(item.id) && item.message === plain) dismissToast(item.id);
    toast({
      message: !count ? t('chat.access.sharedHereSome') : t('chat.access.sharedHere', { count }),
      action: { label: t('chat.access.follow'), run: () => followFromToast(convId, kind, id) },
      timeoutMs: 8000,
    });
  }, 0);
}

/**
 * The sections' hidden hooks for a list or poll made in an end-to-end chat
 * (chat can't import a section; never shown, their `when` is false, so chat
 * runs them itself):
 *   - `card` posts the item's card sealed, with its title, before the link
 *     (as the section's own "Share to chat" does); the link then posts no
 *     second, wordless card. Its selection: the item (with its title) and the chat.
 *   - `seal` seals the item now (moveList, movePoll), once it is linked so
 *     the chat's people are on it. Its selection: the item.
 */
export const E2EE_HOOKS: Readonly<Record<'list' | 'poll', { readonly card: string; readonly seal: string; readonly kind: EntityKind }>> = {
  list: { card: 'lists.chat-card', seal: 'lists.seal-now', kind: 'lists.list' },
  poll: { card: 'polls.chat-card', seal: 'polls.seal-now', kind: 'polls.poll' },
};

/** The chat is end to end (flag e2ee): items made here go in sealed. */
function endToEnd(convId: string): boolean {
  return e2eeFlag() && isE2EChat(conversation(convId));
}

/** Run a section's hidden hook; best effort (false when it is missing or failed). */
async function runHook(id: string, selection: readonly EntityRef[], what: string): Promise<boolean> {
  try {
    const action = await ensureAction(id);
    if (!action) {
      console.warn(`chat e2e: no ${id}; ${what} at the next start`);
      return false;
    }
    await action.run({ ...actionContext.value, selection });
    return true;
  } catch (error) {
    console.warn(`chat e2e: ${id} failed (${what} at the next start)`, error);
    return false;
  }
}

/**
 * In an end-to-end chat, with keys on this device: the card goes in sealed
 * with the item's title. Without keys or without the hook, the link below
 * posts the card as before (it shows "A list", "A poll" there).
 */
async function sealedCardFirst(convId: string, kind: 'list' | 'poll', id: string, title: string): Promise<void> {
  if (!endToEnd(convId) || keysState.peek() !== 'on') return;
  const hook = E2EE_HOOKS[kind];
  await runHook(hook.card, [{ kind: hook.kind, id, title }, { kind: 'chat.conversation', id: convId }], 'its card has no title');
}

/**
 * In an end-to-end chat a list or poll made here is end-to-end too: once it
 * is linked (so the chat's people are on it) its section seals it, as its
 * own create does. When the hook is missing or fails, the section's own
 * moving seals it at the person's next start.
 */
async function sealIfEndToEnd(convId: string, kind: 'list' | 'poll', id: string): Promise<void> {
  if (!endToEnd(convId)) return;
  const hook = E2EE_HOOKS[kind];
  await runHook(hook.seal, [{ kind: hook.kind, id }], `the new ${kind} is sealed`);
}

/**
 * Create a list and link it to the conversation. The link posts a card into
 * the chat (in an end-to-end chat the sealed card goes first). It starts
 * private: only the chat's people can open it.
 */
export async function quickList(convId: string, title: string): Promise<void> {
  const http = getEngine().http;
  const name = title.trim() || 'List';
  const list = await http.post<{ id: string }>('/api/lists', { title: name, visibility: 'private' });
  await sealedCardFirst(convId, 'list', list.id, name);
  const data = await http.post<{ ref?: ChatRef }>(refsUrl(convId), { kind: 'list', id: list.id });
  await sealIfEndToEnd(convId, 'list', list.id);
  sharedHere(convId, 'list', list.id, data.ref);
}

/**
 * Create a poll and link it to the conversation. The link posts a card into
 * the chat (in an end-to-end chat the sealed card goes first). It starts
 * private: only the chat's people can open it.
 */
export async function quickPoll(convId: string, question: string, options: readonly string[]): Promise<void> {
  const http = getEngine().http;
  const asked = question.trim();
  const poll = await http.post<{ id: string }>('/api/polls', {
    question: asked,
    options: options.map((option) => option.trim()).filter(Boolean),
    visibility: 'private',
  });
  await sealedCardFirst(convId, 'poll', poll.id, asked);
  const data = await http.post<{ ref?: ChatRef }>(refsUrl(convId), { kind: 'poll', id: poll.id });
  await sealIfEndToEnd(convId, 'poll', poll.id);
  sharedHere(convId, 'poll', poll.id, data.ref);
}

/** Create a meeting and link it to the conversation; gives the token to put in the message. */
export async function quickMeet(convId: string, title: string): Promise<string> {
  const http = getEngine().http;
  const meet = await http.post<{ id: string; slug?: string }>('/api/meet', { title: title.trim() || 'Meeting' });
  const data = await http.post<{ ref?: ChatRef }>(`/api/chat/conversations/${encodeURIComponent(convId)}/refs`, { kind: 'meet', id: meet.id });
  if (data.ref) upsertRef(convId, data.ref);
  if (data.ref) return refTokenOf(data.ref);
  return meet.slug ? `//${meet.slug.toLowerCase()}` : '';
}
