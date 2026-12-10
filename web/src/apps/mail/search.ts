// Mail in the command bar: what's typed is searched in the primary account's
// mail with Mail's own query language (from:ana has:attachment …), newest
// first, one row per conversation.
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine } from '@engine';
import { getSetting, t } from '@shell';
import { mailboxResolver, tagResolver } from './data/list';
import { ROW_PROPS } from './data/props';
import { KEYWORD, has, type Email } from './data/types';
import { compileMailText } from './query/jmap';
import { mailboxSets } from './state/context';
import { messageUrl } from './state/route';
import type { MailTagDef } from './settings/defs';

const MAIL = 'urn:ietf:params:jmap:mail';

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

const provider: SearchProvider = {
  id: 'mail.search',
  section: 'mail',
  label: 'mail.search.provider',
  async search(_query, text, { limit, signal }) {
    const raw = text.trim();
    if (raw.length < 2) return [];
    const engine = getEngine();
    const session = await engine.jmapSession();
    const account = session.primaryAccounts[MAIL];
    if (!account || signal.aborted) return [];
    const set = mailboxSets.value.get(account);
    const compiled = compileMailText(raw, { mailbox: set ? mailboxResolver(set) : () => null, tag: tagResolver(getSetting<readonly MailTagDef[]>('mail.tags') ?? []) });
    const filter = compiled.problems.length || !compiled.filter ? { text: raw } : compiled.filter;
    const [, got] = await engine.jmap([
      ['Email/query', { accountId: account, filter, sort: [{ property: 'receivedAt', isAscending: false }], collapseThreads: true, limit }],
      ['Email/get', { accountId: account, '#ids': { resultOf: 0, path: '/ids' }, properties: ROW_PROPS }],
    ]);
    if (signal.aborted) return [];
    const list = (got?.list as readonly Email[] | undefined) ?? [];
    return list.map((email, index) => hitOf(account, email, 1 - index / Math.max(limit, 1)));
  },
};

export default provider;
