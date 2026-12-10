import { describe, expect, it } from 'vitest';
import type { Comparator } from '@engine';
import { t } from '@shell';
import { andFilters, compileMailText, type JmapFilter } from '../query/jmap';
import type { MailRoute } from '../state/route';
import type { MailAccount } from './accounts';
import { mailboxResolver, planList, tagResolver, type ListSettings } from './list';
import type { MailboxSet } from './mailboxes';
import { ROW_PROPS } from './props';
import type { Mailbox } from './types';

const account = (id: string, isPrimary = false): MailAccount => ({
  id,
  name: id,
  isPersonal: true,
  isReadOnly: false,
  isPrimary,
  canSubmit: true,
  maxMailboxDepth: null,
  maxSizeAttachmentsPerEmail: null,
  maxDelayedSend: 0,
});

function boxSet(id: string, list: Mailbox[], status: MailboxSet['status'] = 'ready'): MailboxSet {
  const byRole = new Map<string, Mailbox>();
  for (const mailbox of list) if (mailbox.role) byRole.set(mailbox.role, mailbox);
  return { account: id, list, byId: new Map(list.map((mailbox) => [mailbox.id, mailbox])), byRole, tree: [], status, stale: false, refresh: () => undefined };
}

const A1 = boxSet('a1', [
  { id: 'in1', name: 'Inbox', role: 'inbox' },
  { id: 'se1', name: 'Sent', role: 'sent' },
  { id: 'ju1', name: 'Junk', role: 'junk' },
  { id: 'tr1', name: 'Trash', role: 'trash' },
  { id: 'work', name: 'Work' },
]);
const A2 = boxSet('a2', [{ id: 'in2', name: 'Inbox', role: 'inbox' }]);
const ACCOUNTS = [account('a1', true), account('a2')];
const SETS = new Map([
  ['a1', A1],
  ['a2', A2],
]);

const SETTINGS: ListSettings = {
  conversations: true,
  sort: 'oldest',
  sortLevels: [],
  sortEverywhere: false,
  unreadFirst: true,
  pinnedOnTop: true,
  savedSearches: [
    { id: 's1', name: 'From Ana', query: 'from:ana' },
    { id: 't1', name: 'Updates', query: 'from:news', tab: true },
  ],
  tags: [{ keyword: '$label_work', name: 'Work', color: 'blue' }],
};

const route = (fields: Partial<MailRoute> = {}): MailRoute => ({
  account: null,
  box: null,
  view: null,
  q: '',
  scope: 'mail',
  email: null,
  emailAccount: null,
  reader: null,
  compose: null,
  ...fields,
});

const NEWEST: Comparator[] = [{ property: 'receivedAt', isAscending: false }];
const OLDEST: Comparator[] = [{ property: 'receivedAt', isAscending: true }];

const spec = (id: string, filter: JmapFilter | null, sort: readonly Comparator[]) => ({
  source: 'jmap',
  account: id,
  type: 'Email',
  ...(filter ? { filter } : {}),
  sort,
  args: { collapseThreads: true },
  properties: ROW_PROPS,
  pageSize: 60,
});

const compiled = (set: MailboxSet, q: string) => compileMailText(q, { mailbox: mailboxResolver(set), tag: tagResolver(SETTINGS.tags) });

describe('planList', () => {
  it("lists the primary account's inbox, with its sections and sort", () => {
    expect(planList(route(), ACCOUNTS, SETS, SETTINGS)).toEqual({
      parts: [{ account: 'a1', spec: spec('a1', { inMailbox: 'in1' }, OLDEST), folder: 'in1' }],
      byDate: false,
      title: t('mail.role.inbox'),
      problems: [],
      searching: false,
      sections: ['pinned', 'unread'],
      role: 'inbox',
      account: 'a1',
    });
  });

  it('sorts other folders newest first unless asked to sort everywhere', () => {
    const work = planList(route({ box: 'work' }), ACCOUNTS, SETS, SETTINGS);
    expect(work).toMatchObject({ parts: [{ spec: spec('a1', { inMailbox: 'work' }, NEWEST), folder: 'work' }], byDate: true, title: 'Work', sections: [], role: null });
    const custom: ListSettings = { ...SETTINGS, sortEverywhere: true, sort: 'custom', sortLevels: [{ property: 'from', isAscending: true }] };
    expect(planList(route({ box: 'work' }), ACCOUNTS, SETS, custom)?.parts[0]?.spec.sort).toEqual([{ property: 'from', isAscending: true }]);
    expect(planList(route({ box: 'gone' }), ACCOUNTS, SETS, SETTINGS)).toMatchObject({ parts: [{ spec: spec('a1', { inMailbox: 'gone' }, NEWEST), folder: 'gone' }], title: t('mail.role.inbox'), role: null });
  });

  it('picks the account', () => {
    expect(planList(route({ account: 'a2' }), ACCOUNTS, SETS, SETTINGS)?.account).toBe('a2');
    expect(planList(route(), [account('a2'), account('a1')], SETS, SETTINGS)?.account).toBe('a2');
    expect(planList(route({ account: 'a3' }), ACCOUNTS, SETS, SETTINGS)).toBeNull();
    expect(planList(route(), [], SETS, SETTINGS)).toBeNull();
    expect(planList(route(), ACCOUNTS, new Map([['a1', boxSet('a1', [], 'loading')]]), SETTINGS)).toBeNull();
    expect(planList(route(), ACCOUNTS, new Map(), SETTINGS)).toBeNull();
  });

  it('searches mail, one folder or everything', () => {
    const q = 'from:ana in:nowhere';
    const search = compiled(A1, q);
    expect(search.problems).not.toEqual([]);
    expect(planList(route({ box: 'work', q }), ACCOUNTS, SETS, SETTINGS)).toEqual({
      parts: [{ account: 'a1', spec: spec('a1', andFilters({ inMailboxOtherThan: ['ju1', 'tr1'] }, search.filter), NEWEST), folder: null }],
      byDate: true,
      title: 'Work',
      problems: search.problems,
      searching: true,
      sections: [],
      role: null,
      account: 'a1',
    });
    expect(planList(route({ box: 'work', q, scope: 'folder' }), ACCOUNTS, SETS, SETTINGS)?.parts).toEqual([
      { account: 'a1', spec: spec('a1', andFilters({ inMailbox: 'work' }, search.filter), NEWEST), folder: 'work' },
    ]);
    expect(planList(route({ q, scope: 'everything' }), ACCOUNTS, SETS, SETTINGS)?.parts).toEqual([{ account: 'a1', spec: spec('a1', search.filter, NEWEST), folder: null }]);
    expect(planList(route({ q: '   ' }), ACCOUNTS, SETS, SETTINGS)?.searching).toBe(false);
  });

  it('gathers combined views from every account', () => {
    expect(planList(route({ view: 'all:inboxes' }), ACCOUNTS, SETS, SETTINGS)).toEqual({
      parts: [
        { account: 'a1', spec: spec('a1', { inMailbox: 'in1' }, OLDEST), folder: 'in1' },
        { account: 'a2', spec: spec('a2', { inMailbox: 'in2' }, OLDEST), folder: 'in2' },
      ],
      byDate: true,
      title: t('mail.view.inboxes'),
      problems: [],
      searching: false,
      sections: [],
      role: 'inbox',
      account: 'a1',
    });
    expect(planList(route({ view: 'all:inboxes' }), ACCOUNTS, new Map([['a1', A1]]), SETTINGS)).toBeNull();
    expect(planList(route({ view: 'all:inboxes' }), ACCOUNTS, new Map([['a1', A1], ['a2', boxSet('a2', [], 'loading')]]), SETTINGS)).toBeNull();
    expect(planList(route({ view: 'all:sent' }), ACCOUNTS, SETS, SETTINGS)).toMatchObject({
      parts: [{ account: 'a1', spec: spec('a1', { inMailbox: 'se1' }, NEWEST), folder: 'se1' }],
      byDate: true,
      title: t('mail.view.sent'),
      sections: [],
      role: 'sent',
    });
    expect(planList(route({ view: 'all:drafts' }), ACCOUNTS, SETS, SETTINGS)).toBeNull();
    expect(planList(route({ view: 'all:unread' }), ACCOUNTS, SETS, SETTINGS)?.parts.map((part) => part.spec.filter)).toEqual([
      { operator: 'AND', conditions: [{ inMailboxOtherThan: ['ju1', 'tr1'] }, { notKeyword: '$seen' }] },
      { notKeyword: '$seen' },
    ]);
    expect(planList(route({ view: 'all:starred' }), ACCOUNTS, SETS, SETTINGS)?.parts.map((part) => part.spec.filter)).toEqual([{ hasKeyword: '$flagged' }, { hasKeyword: '$flagged' }]);
    expect(planList(route({ view: 'all:all' }), ACCOUNTS, SETS, SETTINGS)).toMatchObject({
      parts: [{ spec: { filter: { inMailboxOtherThan: ['ju1', 'tr1'] } }, folder: null }, { spec: spec('a2', null, NEWEST), folder: null }],
      title: t('mail.view.all'),
      role: null,
    });
  });

  it('searches combined views, reporting problems once', () => {
    const plan = planList(route({ view: 'all:inboxes', q: 'in:work' }), ACCOUNTS, SETS, SETTINGS);
    expect(plan?.parts.map((part) => [part.spec.filter, part.folder])).toEqual([
      [andFilters({ inMailbox: 'in1' }, compiled(A1, 'in:work').filter), null],
      [andFilters({ inMailbox: 'in2' }, compiled(A2, 'in:work').filter), null],
    ]);
    expect(compiled(A1, 'in:work').problems).toEqual([]);
    expect(plan?.problems).toEqual(compiled(A2, 'in:work').problems);
    expect(plan?.problems).not.toEqual([]);
    expect(planList(route({ view: 'all:inboxes', q: 'in:nowhere' }), ACCOUNTS, SETS, SETTINGS)?.problems).toEqual(compiled(A1, 'in:nowhere').problems);
  });

  it('lists tags, saved searches and inbox tabs', () => {
    expect(planList(route({ view: 'tag:$label_work' }), ACCOUNTS, SETS, SETTINGS)).toMatchObject({
      parts: [{ spec: spec('a1', { hasKeyword: '$label_work' }, NEWEST), folder: null }],
      title: 'Work',
      role: null,
      sections: [],
    });
    expect(planList(route({ view: 'tag:$other' }), ACCOUNTS, SETS, SETTINGS)?.title).toBe('$other');
    expect(planList(route({ view: 'saved:s1' }), ACCOUNTS, SETS, SETTINGS)).toMatchObject({
      parts: [{ spec: spec('a1', compiled(A1, 'from:ana').filter, NEWEST), folder: null }],
      title: 'From Ana',
    });
    expect(planList(route({ view: 'tab:t1' }), ACCOUNTS, SETS, SETTINGS)).toMatchObject({
      parts: [{ spec: spec('a1', andFilters({ inMailbox: 'in1' }, compiled(A1, 'from:news').filter), NEWEST), folder: 'in1' }],
      title: 'Updates',
      sections: [],
    });
    expect(planList(route({ view: 'saved:gone' }), ACCOUNTS, SETS, SETTINGS)).toMatchObject({ parts: [{ folder: 'in1' }], role: 'inbox' });
    const searched = planList(route({ view: 'tag:$label_work', q: 'from:bo' }), ACCOUNTS, SETS, SETTINGS);
    expect(searched?.parts).toEqual([{ account: 'a1', spec: spec('a1', andFilters({ hasKeyword: '$label_work' }, compiled(A1, 'from:bo').filter), NEWEST), folder: null }]);
  });
});
