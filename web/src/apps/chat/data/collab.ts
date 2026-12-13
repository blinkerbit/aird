// Lists, polls and meetings in chat: `#name` (list), `$$name` (poll) and
// `//name` (meeting) tokens, optionally with a list:/poll:/meet: prefix, as
// the old chat page read them. Tokens are linked to the conversation
// on send; clicking one opens the item.
import { getEngine } from '@engine';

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

/** Tokens in a message that should be linked when it's sent: a prefix, or a name with a '-'. */
export function mentionTokens(text: string): CollabTrigger[] {
  const found: CollabTrigger[] = [];
  for (const part of String(text || '').split(/\s+/)) {
    const trig = triggerFromToken(trimPunctuation(part));
    if (!trig?.query) continue;
    if (!trig.explicit && !trig.query.includes('-')) continue;
    found.push(trig);
  }
  return found;
}

/** Link the message's tokens to the conversation (unknown or private names stay text). */
export async function linkMentionTokens(convId: string, text: string): Promise<void> {
  for (const trig of mentionTokens(text)) {
    try {
      await getEngine().http.post(`/api/chat/conversations/${encodeURIComponent(convId)}/refs`, { kind: trig.kind, slug: trig.query });
    } catch {
      // Not every name is an item you may share.
    }
  }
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

/** Create a list and link it to the conversation. The link posts a card into the chat. */
export async function quickList(convId: string, title: string): Promise<void> {
  const http = getEngine().http;
  const list = await http.post<{ id: string }>('/api/lists', { title: title.trim() || 'List' });
  await http.post(`/api/chat/conversations/${encodeURIComponent(convId)}/refs`, { kind: 'list', id: list.id });
}

/** Create a poll and link it to the conversation. The link posts a card into the chat. */
export async function quickPoll(convId: string, question: string, options: readonly string[]): Promise<void> {
  const http = getEngine().http;
  const poll = await http.post<{ id: string }>('/api/polls', {
    question: question.trim(),
    options: options.map((option) => option.trim()).filter(Boolean),
  });
  await http.post(`/api/chat/conversations/${encodeURIComponent(convId)}/refs`, { kind: 'poll', id: poll.id });
}

/** Create a meeting and link it to the conversation; gives the token to put in the message. */
export async function quickMeet(convId: string, title: string): Promise<string> {
  const http = getEngine().http;
  const meet = await http.post<{ id: string; slug?: string }>('/api/meet', { title: title.trim() || 'Meeting' });
  const data = await http.post<{ ref?: { token?: string } }>(`/api/chat/conversations/${encodeURIComponent(convId)}/refs`, { kind: 'meet', id: meet.id });
  return data.ref?.token ?? (meet.slug ? `//${meet.slug}` : '');
}
