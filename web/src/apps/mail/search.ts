// Mail in the command bar: what's typed is searched with Mail's own query
// language (from:ana has:attachment …) in every mail account (own, shared and
// group mailboxes, Junk and Trash left out unless the search names a folder),
// newest first, one row per conversation. The first row opens the same search
// in Mail.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';
import type { JmapSession } from '@engine';
import { getSetting, t } from '@shell';
import { queryContext } from './data/list';
import type { MailboxSet } from './data/mailboxes';
import { ROW_PROPS } from './data/props';
import { KEYWORD, has, type Email } from './data/types';
import { andFilters, compileMailText, mentionsFolder, type JmapFilter } from './query/jmap';
import { mailboxSets } from './state/context';
import { messageUrl, routeUrl } from './state/route';
import type { MailTagDef } from './settings/defs';

const MAIL = 'urn:ietf:params:jmap:mail';
/** Most accounts asked at once. */
const MAX_ACCOUNTS = 6;

function hitOf(account: string, email: Email, score: number): SearchHit {
  const from = email.from?.[0];
  const sender = from?.name || from?.email || '';
  const title = email.subject?.trim() || t('mail.list.noSubject');
  const subtitle = [sender, email.preview?.trim()].filter(Boolean).join(' — ');
  const at = email.receivedAt ? Date.parse(email.receivedAt) : undefined;
  return {
    ref: { kind: 'mail.email', id: email.id, accountId: account, title, url: messageUrl(account, email.id) },
    title,
    ...(subtitle ? { subtitle } : {}),
    icon: has(email.keywords, KEYWORD.seen) ? 'mail-open' : 'mail',
    ...(at !== undefined && Number.isFinite(at) ? { at } : {}),
    score,
  };
}

/** The row that opens the whole search in Mail. */
export function searchInMailHit(text: string): SearchHit {
  const title = t('mail.search.inMail', { query: text });
  return { ref: { kind: 'mail.mailbox', id: `search:${text}`, title, url: routeUrl({ q: text }) }, title, icon: 'search', score: 1 };
}

/** The mail accounts to search, the primary one first. */
export function mailAccounts(session: Pick<JmapSession, 'accounts' | 'primaryAccounts'>): string[] {
  const primary = session.primaryAccounts[MAIL];
  return Object.entries(session.accounts)
    .filter(([, account]) => MAIL in account.accountCapabilities)
    .map(([id]) => id)
    .sort((a, b) => Number(b === primary) - Number(a === primary))
    .slice(0, MAX_ACCOUNTS);
}

/**
 * What to ask one account: the typed search, Junk and Trash left out unless it
 * names a folder; null when it names a folder this account hasn't. Other terms
 * it can't use are searched as typed words.
 */
export function accountFilter(text: string, set: MailboxSet | undefined, tags: readonly MailTagDef[]): JmapFilter | null {
  const compiled = compileMailText(text, set ? queryContext(set, tags) : { mailbox: () => null, tag: (name) => name, tagKeywords: tags.map((tag) => tag.keyword) });
  if (compiled.problems.some((problem) => problem.reason === 'unknownFolder')) return null;
  const filter = compiled.problems.length || !compiled.filter ? { text } : compiled.filter;
  if (!set || mentionsFolder(compiled.node, compiled.problems)) return filter;
  const skip = ['junk', 'trash'].map((role) => set.byRole.get(role)?.id).filter((id): id is string => !!id);
  return andFilters(skip.length ? { inMailboxOtherThan: skip } : null, filter) ?? filter;
}

/** Each account to ask, with its filter; the first account with the words as typed when none can take the search. */
export function searchPlan(text: string, accounts: readonly string[], tags: readonly MailTagDef[], sets: ReadonlyMap<string, MailboxSet>): { account: string; filter: JmapFilter }[] {
  const asks = accounts.flatMap((account) => {
    const filter = accountFilter(text, sets.get(account), tags);
    return filter ? [{ account, filter }] : [];
  });
  const first = accounts[0];
  return asks.length || !first ? asks : [{ account: first, filter: { text } }];
}

const provider: SearchProvider = {
  id: 'mail.search',
  section: 'mail',
  label: 'mail.search.provider',
  async search(_query, text, { limit, signal }) {
    const raw = text.trim();
    if (raw.length < 2) return [];
    const engine = getEngine();
    const accounts = mailAccounts(await engine.jmapSession());
    if (!accounts.length || signal.aborted) return [];
    const asks = searchPlan(raw, accounts, getSetting<readonly MailTagDef[]>('mail.tags') ?? [], mailboxSets.value);
    const calls = asks.flatMap(({ account: accountId, filter }, index) => [
      ['Email/query', { accountId, filter, sort: [{ property: 'receivedAt', isAscending: false }], collapseThreads: true, limit }] as const,
      ['Email/get', { accountId, '#ids': { resultOf: index * 2, path: '/ids' }, properties: ROW_PROPS }] as const,
    ]);
    const answers = await engine.jmap(calls);
    if (signal.aborted) return [];
    const found = asks.flatMap(({ account }, index) => ((answers[index * 2 + 1]?.list as readonly Email[] | undefined) ?? []).map((email) => ({ account, email })));
    // Newest first across accounts.
    found.sort((a, b) => Date.parse(b.email.receivedAt ?? '') - Date.parse(a.email.receivedAt ?? '') || 0);
    const hits = found.slice(0, limit).map(({ account, email }, index) => hitOf(account, email, 0.99 - index / Math.max(limit, 1)));
    return [searchInMailHit(raw), ...hits];
  },
};

export default provider;
