// Highlighted snippets in search results (JMAP SearchSnippet/get): the words
// searched for, marked in each row's subject and preview. Rows ask as they
// show; the asks of one moment go out together, one call per account.
//
//   setSnippetSearch(plan.parts)            // the list says what it searches (null: not searching)
//   <SnippetText account id part="preview" text={email.preview} />   // in a row
import { signal, type Signal } from '@preact/signals';
import { getEngine } from '@engine';
import type { JmapFilter } from './jmap';

export interface Highlight {
  readonly text: string;
  readonly hit: boolean;
}

export interface Snippet {
  readonly subject: readonly Highlight[] | null;
  readonly preview: readonly Highlight[] | null;
}

/** Most ids in one SearchSnippet/get. */
const CHUNK = 50;

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** HTML-escaped text as plain text (other tags dropped). */
function decode(html: string): string {
  return html.replace(/<[^<>]*>/g, '').replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
    if (name.startsWith('#x') || name.startsWith('#X')) return String.fromCodePoint(Number.parseInt(name.slice(2), 16) || 0xfffd);
    if (name.startsWith('#')) return String.fromCodePoint(Number.parseInt(name.slice(1), 10) || 0xfffd);
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** A snippet's text, split where the server marked the matches (<mark>…</mark>). */
export function parseHighlight(html: string | null | undefined): Highlight[] | null {
  if (typeof html !== 'string' || !html) return null;
  const out: Highlight[] = [];
  let at = 0;
  for (const match of html.matchAll(/<mark>([\s\S]*?)<\/mark>/gi)) {
    if (match.index > at) out.push({ text: decode(html.slice(at, match.index)), hit: false });
    out.push({ text: decode(match[1] ?? ''), hit: true });
    at = match.index + match[0].length;
  }
  if (at < html.length) out.push({ text: decode(html.slice(at)), hit: false });
  const parts = out.filter((part) => part.text !== '');
  return parts.some((part) => part.hit) ? parts : null;
}

const TEXT_CONDITIONS = new Set(['text', 'subject', 'body']);

/** Whether a filter searches words (snippets only mark words). */
export function searchesText(filter: unknown): boolean {
  if (!filter || typeof filter !== 'object') return false;
  const node = filter as { operator?: unknown; conditions?: unknown };
  if (typeof node.operator === 'string' && Array.isArray(node.conditions)) {
    // Words under NOT aren't in the mail found.
    return node.operator !== 'NOT' && node.conditions.some(searchesText);
  }
  return Object.keys(node).some((key) => TEXT_CONDITIONS.has(key));
}

interface Search {
  readonly key: string;
  readonly filters: ReadonlyMap<string, JmapFilter>;
}

/** What the list searches now. */
const current = signal<Search | null>(null);
/** Snippets of the current search: "account\nid" → snippet (null: none; undefined: not here yet). */
let found = new Map<string, Signal<Snippet | null | undefined>>();
/** "account\nid" already asked for in the current search. */
let asked = new Set<string>();
const waiting = new Map<string, Set<string>>();
let flushing = false;

/** The list's search, per account; null when it isn't searching. */
export function setSnippetSearch(parts: readonly { readonly account: string; readonly filter: unknown }[] | null): void {
  const usable = (parts ?? []).filter((part) => searchesText(part.filter));
  const key = usable.length ? JSON.stringify(usable.map((part) => [part.account, part.filter])) : '';
  if ((current.peek()?.key ?? '') === key) return;
  found = new Map();
  asked = new Set();
  waiting.clear();
  current.value = key ? { key, filters: new Map(usable.map((part) => [part.account, part.filter as JmapFilter])) } : null;
}

function slot(account: string, id: string): Signal<Snippet | null | undefined> {
  const key = `${account}\n${id}`;
  let value = found.get(key);
  if (!value) {
    value = signal<Snippet | null | undefined>(undefined);
    found.set(key, value);
  }
  return value;
}

async function ask(search: Search, account: string, ids: readonly string[]): Promise<void> {
  const filter = search.filters.get(account);
  const settle = (id: string, snippet: Snippet | null) => {
    if (current.peek() === search) slot(account, id).value = snippet;
  };
  if (!filter) {
    ids.forEach((id) => settle(id, null));
    return;
  }
  try {
    const [result] = await getEngine().jmap([['SearchSnippet/get', { accountId: account, filter, emailIds: [...ids] }]]);
    const list = (result?.list as readonly { emailId?: string; subject?: string | null; preview?: string | null }[] | undefined) ?? [];
    const got = new Map(list.map((item) => [item.emailId ?? '', item]));
    for (const id of ids) {
      const item = got.get(id);
      const subject = parseHighlight(item?.subject);
      const preview = parseHighlight(item?.preview);
      settle(id, subject || preview ? { subject, preview } : null);
    }
  } catch {
    // No snippets (offline, or a server without them): rows show their own text.
    ids.forEach((id) => settle(id, null));
  }
}

function flush(): void {
  flushing = false;
  const search = current.peek();
  const asks = [...waiting.entries()];
  waiting.clear();
  if (!search) return;
  for (const [account, ids] of asks) {
    const list = [...ids];
    for (let at = 0; at < list.length; at += CHUNK) void ask(search, account, list.slice(at, at + CHUNK));
  }
}

/** A row's snippet while searching words; null otherwise (or until it arrives). */
export function useSnippet(account: string, id: string): Snippet | null {
  const search = current.value;
  if (!search?.filters.has(account)) return null;
  const value = slot(account, id);
  const key = `${account}\n${id}`;
  if (value.peek() === undefined && !asked.has(key)) {
    asked.add(key);
    waiting.set(account, (waiting.get(account) ?? new Set()).add(id));
    if (!flushing) {
      flushing = true;
      queueMicrotask(flush);
    }
  }
  return value.value ?? null;
}

/** Text with its matches marked. */
export function Highlighted({ parts }: Readonly<{ parts: readonly Highlight[] }>) {
  let offset = 0;
  return (
    <>
      {parts.map((part) => {
        const at = offset;
        offset += part.text.length;
        return part.hit ? (
          <mark key={at} class="mail-hit">
            {part.text}
          </mark>
        ) : (
          <span key={at}>{part.text}</span>
        );
      })}
    </>
  );
}

/** A row's subject or preview, with the search's matches marked when there is a snippet. */
export function SnippetText({ account, id, part, text }: Readonly<{ account: string; id: string; part: 'subject' | 'preview'; text: string }>) {
  const snippet = useSnippet(account, id);
  const marked = snippet?.[part];
  return marked ? <Highlighted parts={marked} /> : <>{text}</>;
}
