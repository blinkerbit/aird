// Work across all of a tag's (or a view's) mail: take a tag off every message
// and put it back on the same ones, mark everything read, empty a folder into
// Trash. Undo can't lean on the engine alone here: it only remembers what
// messages looked like when they were loaded, and most of these never were.
import { getEngine } from '@engine';
import type { MailAccount } from '../data/accounts';
import { allIds } from '../data/folders';
import { applyUpdates, type Done } from '../data/mutate';
import { KEYWORD, SYSTEM_KEYWORDS } from '../data/types';
import { andFilters, type JmapFilter } from '../query/jmap';

/** How many of the latest messages (per mailbox) are looked through for keywords no tag is made for. */
export const KEYWORD_SAMPLE = 500;

export interface FoundKeyword {
  readonly keyword: string;
  /** How many of the messages looked at carry it. */
  readonly count: number;
}

/** Keywords on messages that are neither state ($seen, …) nor a tag yet, most used first. */
export function looseKeywords(emails: readonly { readonly keywords?: Readonly<Record<string, boolean>> | null }[], tags: Iterable<string>): FoundKeyword[] {
  const known = new Set([...tags].map((keyword) => keyword.toLowerCase()));
  const counts = new Map<string, number>();
  for (const email of emails) {
    for (const [keyword, on] of Object.entries(email.keywords ?? {})) {
      const lower = keyword.toLowerCase();
      if (!on || SYSTEM_KEYWORDS.has(lower) || known.has(lower)) continue;
      counts.set(keyword, (counts.get(keyword) ?? 0) + 1);
    }
  }
  return [...counts].map(([keyword, count]) => ({ keyword, count })).sort((a, b) => b.count - a.count || a.keyword.localeCompare(b.keyword));
}

/** Look through the latest mail of each mailbox for keywords no tag is made for. */
export async function findLooseKeywords(accounts: readonly Pick<MailAccount, 'id'>[], tags: Iterable<string>): Promise<FoundKeyword[]> {
  const engine = getEngine();
  const emails: { keywords?: Readonly<Record<string, boolean>> | null }[] = [];
  for (const account of accounts) {
    const [, got] = await engine.jmap([
      ['Email/query', { accountId: account.id, sort: [{ property: 'receivedAt', isAscending: false }], limit: KEYWORD_SAMPLE }],
      ['Email/get', { accountId: account.id, '#ids': { resultOf: 0, path: '/ids' }, properties: ['keywords'] }],
    ]);
    emails.push(...((got?.list as typeof emails | undefined) ?? []));
  }
  return looseKeywords(emails, tags);
}

/** A name for a tag made from a keyword: "$label1" → "label1", "client_x" → "client x". */
export function nameForKeyword(keyword: string): string {
  return keyword.replace(/^\$+/, '').replace(/_+/g, ' ').trim() || keyword;
}

/** Where something was changed: account → message ids. */
export type Touched = ReadonlyMap<string, readonly string[]>;

export const touchedCount = (touched: Touched): number => [...touched.values()].reduce((sum, ids) => sum + ids.length, 0);

/** A keyword as one step of a patch path ("/" and "~" escaped: other apps' labels may have them). */
export const keywordPath = (keyword: string): string => `keywords/${keyword.replaceAll('~', '~0').replaceAll('/', '~1')}`;

function setKeyword(touched: Touched, keyword: string, on: boolean, label: string): Done[] {
  return [...touched].map(([account, ids]) => applyUpdates(account, new Map(ids.map((id) => [id, { [keywordPath(keyword)]: on ? true : null }])), label));
}

/** Take a tag off every message in these accounts; resolves with what it was taken off. */
export async function untagEverywhere(accounts: readonly Pick<MailAccount, 'id'>[], keyword: string, label: string): Promise<Touched> {
  const touched = new Map<string, readonly string[]>();
  for (const account of accounts) {
    const ids = await allIds(account.id, { hasKeyword: keyword });
    if (ids.length) touched.set(account.id, ids);
  }
  setKeyword(touched, keyword, false, label);
  return touched;
}

/** Put a tag back on the messages it was taken off. */
export function retag(touched: Touched, keyword: string, label: string): Done[] {
  return setKeyword(touched, keyword, true, label);
}

/** Mark everything a filter finds read; Undo marks the same messages unread again. */
export async function markAllRead(account: string, filter: JmapFilter | null, label: string): Promise<{ count: number; undo: () => void }> {
  const ids = await allIds(account, andFilters(filter, { notKeyword: KEYWORD.seen }) ?? { notKeyword: KEYWORD.seen });
  const touched: Touched = new Map(ids.length ? [[account, ids]] : []);
  setKeyword(touched, KEYWORD.seen, true, label);
  return {
    count: ids.length,
    undo: () => {
      setKeyword(touched, KEYWORD.seen, false, label);
    },
  };
}

/** Move everything in a folder to Trash; Undo moves the same messages back. */
export async function emptyIntoTrash(account: string, folder: string, trash: string, label: string): Promise<{ count: number; undo: () => void }> {
  const ids = await allIds(account, { inMailbox: folder });
  const move = (from: string, to: string) => applyUpdates(account, new Map(ids.map((id) => [id, { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true }])), label);
  if (ids.length) move(folder, trash);
  return {
    count: ids.length,
    undo: () => {
      if (ids.length) move(trash, folder);
    },
  };
}
