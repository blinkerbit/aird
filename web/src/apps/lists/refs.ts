// References to lists and lines: '$$groceries' and '$$groceries/milk-ab12'.
// The suggestions (recent lists for '$$' alone; a list's lines after
// '$$groceries/'), the peeks and the large view, and "Give people here
// access?" for people where the reference is written who can't open the list
// (offered only to people who may pass the list on: its owner, or anyone when
// the owner allows it). Chips stay current through the server's 'refs'
// frames (a list's progress or title, a line ticked); Lists' own frames only
// make the suggestions ask again.
//
// End-to-end lists: the server can neither read nor search their titles and
// lines, so this device opens them. A list's lines are opened when asked for
// ('$$groceries/'); lines anywhere (by their words) come from the server's
// search, the device's index (lines opened here before) and the lines of the
// newest end-to-end lists, opened now, with nothing twice.
import type { RefKindDef, RefKindExtras, RefOption, ResolvedRef } from '@contracts/refs';
import { getEngine } from '@engine';
import { invalidateRefs, serverName } from '@lib/refs';
import { LISTS_TOPIC, onLive } from './data/live';
import type { ItemRecord, ListRecord } from './data/model';
import { toItem } from './data/model';
import { itemField, keysOn, listSpace, LOCKED, looksSealed, openNow, TITLE_FIELD } from './e2ee/sealed';

const BASE = '/api/next/lists';
/** Lists asked for once are kept this long, so typing doesn't ask again for every letter. */
const LISTS_TTL_MS = 20_000;
/** End-to-end lists whose lines a search for lines anywhere opens here (the newest first). */
export const SEALED_LISTS = 20;

type Def = RefKindDef & RefKindExtras;

interface GetReply<T> {
  readonly list?: readonly T[];
}

interface SearchHit {
  readonly kind: 'list' | 'item';
  readonly listId: string;
  readonly itemId: string | null;
  readonly title: string;
  readonly listTitle: string;
}

let cached: { readonly at: number; readonly lists: Promise<readonly ListRecord[]> } | null = null;

/** The reader's lists, newest first (the server's order). */
function myLists(signal?: AbortSignal): Promise<readonly ListRecord[]> {
  const now = Date.now();
  if (cached && now - cached.at < LISTS_TTL_MS) return cached.lists;
  const lists = getEngine()
    .http.post<GetReply<ListRecord>>(`${BASE}/get`, { type: 'List', account: 'me', ids: null }, signal ? { signal } : {})
    .then((reply) => reply.list ?? []);
  cached = { at: now, lists };
  lists.catch(() => {
    if (cached?.lists === lists) cached = null;
  });
  return lists;
}

/** Forget what was asked (a list changed, or tests). */
export function forgetLists(): void {
  cached = null;
  listOfLine.clear();
  linesCache.clear();
}

async function oneList(id: string): Promise<ListRecord | null> {
  const reply = await getEngine().http.post<GetReply<ListRecord>>(`${BASE}/get`, { type: 'List', account: 'me', ids: [id] });
  return reply.list?.[0] ?? null;
}

/** "3 of 8 done", "8 of 8 done ✓", or how many lines a bullet list has. */
function progressText(list: ListRecord): string {
  // The picker shows these as they are: the text is built with the app's words by the peek.
  const { done, total } = list.progress;
  if (list.kind === 'bullet' || !total) return list.mine ? '' : list.organizer;
  return `${done}/${total}${done === total ? ' ✓' : ''}`;
}

export function listOption(list: ListRecord): RefOption {
  const subtitle = progressText(list);
  return {
    kind: 'list',
    id: list.id,
    title: list.title,
    icon: 'list-checks',
    ...(subtitle ? { subtitle } : {}),
    ...(list.slug ? { name: list.slug.toLowerCase() } : {}),
  };
}

/** A line's list, by line id, from the suggestions shown (for "Give people here access?"). */
const listOfLine = new Map<string, string>();

function lineOption(itemId: string, text: string, listId: string, listTitle: string): RefOption {
  listOfLine.set(itemId, listId);
  const first = text.trim().split('\n')[0] ?? '';
  return { kind: 'line', id: itemId, title: first || listTitle, subtitle: listTitle, icon: 'check' };
}

function matches(text: string, query: string): boolean {
  return text.toLowerCase().includes(query.toLowerCase());
}

/** End-to-end lists' titles opened on this device ('🔒' when it can't), so they are found and shown by name. */
function opened(lists: readonly ListRecord[]): Promise<ListRecord[]> {
  return Promise.all(lists.map(async (list) => (looksSealed(list.title) ? { ...list, title: await openNow(listSpace(list.id), TITLE_FIELD, list.title) } : list)));
}

/** A list the server can't read or search: end-to-end (the record says so with the e2ee flag), or sealed already. */
function isSealed(list: ListRecord): boolean {
  return (list as ListRecord & { readonly e2e?: unknown }).e2e === true || looksSealed(list.title);
}

/** A list's lines, asked for once a while (like the lists). */
const linesCache = new Map<string, { readonly at: number; readonly lines: Promise<readonly ItemRecord[]> }>();

/**
 * A list's lines with their text opened here (sealed text this device can't
 * open is left out). Not cut short when the search that asked moves on: the
 * next letter typed uses them.
 */
function linesOf(list: ListRecord): Promise<readonly ItemRecord[]> {
  const now = Date.now();
  const kept = linesCache.get(list.id);
  if (kept && now - kept.at < LISTS_TTL_MS) return kept.lines;
  const lines = getEngine()
    .http.post<GetReply<Readonly<Record<string, unknown>>>>(`${BASE}/get`, { type: 'ListItem', account: list.id, ids: null })
    .then((reply) =>
      Promise.all(
        (reply.list ?? []).map(async (raw) => {
          const item = toItem(raw, list.id);
          return looksSealed(item.text) ? { ...item, text: await openNow(listSpace(list.id), itemField(item.id, 'text'), item.text) } : item;
        }),
      ),
    )
    .then((items) => items.filter((item) => item.text !== LOCKED));
  linesCache.set(list.id, { at: now, lines });
  lines.catch(() => {
    if (linesCache.get(list.id)?.lines === lines) linesCache.delete(list.id);
  });
  return lines;
}

/** Every word of the query is in the text. */
function hasWords(text: string, words: string): boolean {
  return words.split(/\s+/).every((word) => !word || matches(text, word));
}

/** Lines found anywhere, from wherever they came from: one option each, the first source's. */
function merged(groups: readonly (readonly RefOption[])[], limit: number): RefOption[] {
  const seen = new Set<string>();
  const out: RefOption[] = [];
  for (const option of groups.flat()) {
    if (seen.has(option.id)) continue;
    seen.add(option.id);
    out.push(option);
  }
  return out.slice(0, limit);
}

async function serverLines(words: string, limit: number, signal: AbortSignal): Promise<readonly RefOption[]> {
  const reply = await getEngine().http.get<{ hits?: readonly SearchHit[] }>(`${BASE}/search`, { query: { q: words, limit: limit * 2 }, signal });
  return (reply.hits ?? [])
    .filter((hit) => hit.kind === 'item' && hit.itemId)
    .map((hit) => lineOption(hit.itemId ?? '', hit.title, hit.listId, hit.listTitle));
}

/** Lines of end-to-end lists found on this device: those it opened before (its index), and the newest lists' opened now. */
async function deviceLines(words: string, limit: number, signal: AbortSignal): Promise<readonly RefOption[]> {
  const lib = await keysOn();
  if (!lib || signal.aborted) return [];
  const indexed = lib.search
    .query(words, { kinds: ['line'], limit: limit * 2 })
    .then((docs) =>
      docs
        .filter((doc) => doc.space.startsWith('list:') && hasWords(doc.text, words))
        .map((doc) => lineOption(doc.id.replace(/^line:/, ''), doc.text, doc.space.slice('list:'.length), doc.title ?? '')),
    )
    .catch(() => [] as RefOption[]);
  const newest = (await opened((await myLists(signal)).filter(isSealed).slice(0, SEALED_LISTS))).filter((list) => list.title !== LOCKED);
  const opens = await Promise.all(
    newest.map(async (list) => {
      try {
        const lines = await linesOf(list);
        return lines.filter((item) => item.text.trim() && hasWords(item.text, words)).map((item) => lineOption(item.id, item.text, list.id, list.title));
      } catch {
        return [];
      }
    }),
  );
  return merged([...opens, await indexed], limit * 2);
}

async function searchLists(text: string, limit: number, signal: AbortSignal): Promise<readonly RefOption[]> {
  const query = text.trim();
  const lists = await opened(await myLists(signal));
  const found = query ? lists.filter((list) => matches(list.title, query) || list.slug.toLowerCase().startsWith(query.toLowerCase())) : lists;
  return found.slice(0, limit).map(listOption);
}

async function searchLines(text: string, limit: number, signal: AbortSignal): Promise<readonly RefOption[]> {
  const slash = text.indexOf('/');
  if (slash < 0) {
    // The picker for every kind: lines anywhere, by their words (the server's, then this device's).
    const words = text.trim();
    if (words.length < 2) return [];
    const [server, device] = await Promise.all([serverLines(words, limit, signal), deviceLines(words, limit, signal).catch(() => [])]);
    return merged([server, device], limit);
  }
  const slug = text.slice(0, slash).toLowerCase();
  const query = text.slice(slash + 1).trim();
  const found = (await myLists(signal)).find((entry) => entry.slug.toLowerCase() === slug);
  if (!found) return [];
  const [list = found] = isSealed(found) ? await opened([found]) : [found];
  // Lines are asked for again each time here: the list being written about may have just changed.
  linesCache.delete(list.id);
  const lines = await linesOf(list);
  if (signal.aborted) return [];
  return lines
    .filter((item) => item.text.trim() && (!query || matches(item.text, query)))
    .slice(0, limit)
    .map((item) => lineOption(item.id, item.text, list.id, list.title));
}

async function listIdOf(option: RefOption): Promise<string | null> {
  if (option.kind === 'list') return option.id;
  const known = listOfLine.get(option.id);
  if (known) return known;
  const found = await getEngine().http.get<{ listId?: string }>(`${BASE}/find`, { query: { item: option.id } });
  return found.listId ?? null;
}

/** Of `people`, those who can't open the list yet; none when you may not pass it on (so nobody is asked). */
export async function listNeedsAccess(option: RefOption, people: readonly string[]): Promise<readonly string[]> {
  const listId = await listIdOf(option);
  const list = listId ? await oneList(listId) : null;
  if (!list?.mayShare || list.visibility === 'public') return [];
  const can = new Set([list.organizer, ...list.participants].map((name) => name.toLowerCase()));
  for (const group of list.groups ?? []) for (const name of group.people ?? []) if (!(list.except ?? []).includes(name)) can.add(name.toLowerCase());
  return people.filter((name) => !can.has(name.toLowerCase()));
}

/** "Give people here access?" → yes: they're added to the list's people, as sharing does. */
export async function shareList(option: RefOption, people: readonly string[]): Promise<void> {
  const listId = await listIdOf(option);
  if (!listId || !people.length) return;
  await getEngine().change({ source: 'lists', account: 'me', type: 'List', update: { [listId]: { addPeople: [...people] } }, label: 'share' }).done;
  cached = null;
  invalidateRefs('list');
  invalidateRefs('line');
}

export function listHref(item: ResolvedRef): string {
  return item.entity?.url ?? (item.entity?.id ? `/lists?id=${encodeURIComponent(item.entity.id)}` : '/lists');
}

const list: Def = {
  kind: 'list',
  icon: 'list-checks',
  label: 'core.refs.kind.list',
  search: (text, { limit, signal }) => searchLists(text, limit, signal),
  name: (option) => (option.name ? Promise.resolve(option.name) : serverName(option)),
  peek: () => import('./ui/refs/peek').then((module) => ({ default: module.ListPeek })),
  view: () => import('./ui/refs/peek').then((module) => ({ default: module.ListRefView })),
  href: listHref,
  needsAccess: listNeedsAccess,
  share: shareList,
};

const line: Def = {
  kind: 'line',
  icon: 'check',
  label: 'core.refs.kind.line',
  search: (text, { limit, signal }) => searchLines(text, limit, signal),
  // The server names a line from its stored text, so the words shown here (an end-to-end line's,
  // opened on this device) never go with the request.
  name: (option) => serverName({ ...option, title: '' }),
  peek: () => import('./ui/refs/peek').then((module) => ({ default: module.LinePeek })),
  view: () => import('./ui/refs/peek').then((module) => ({ default: module.ListRefView })),
  href: listHref,
  needsAccess: listNeedsAccess,
  share: shareList,
};

let following = false;

/** Lists' own live frames: the lists the suggestions offer are asked for again (chips follow the 'refs' frames). */
export function followLists(): void {
  if (following) return;
  following = true;
  try {
    onLive((event) => {
      if (event === 'reconnected' || event.topic === LISTS_TOPIC) cached = null;
    });
  } catch {
    following = false;
  }
}

followLists();

const defs: readonly Def[] = [list, line];
export default defs;
