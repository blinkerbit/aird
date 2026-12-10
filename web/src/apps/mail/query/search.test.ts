import { describe, expect, it } from 'vitest';
import { fromISODate, type PlainDate } from '@lib/time';
import { t } from '@shell';
import type { MailAccount } from '../data/accounts';
import { planList, type ListSettings } from '../data/list';
import type { MailboxSet } from '../data/mailboxes';
import type { Mailbox } from '../data/types';
import type { MailRoute } from '../state/route';
import { compileMailText, mentionsFolder, namesFolder, type MailQueryContext } from './jmap';
import { EMPTY_FORM, readFilters, toggleFlag, writeFilters } from './filters';
import { RECENT_LIMIT, withRecent } from './recent';
import { nameFor, ruleUrl, savedScope } from './saved';
import { parseHighlight, searchesText } from './snippets';

const TODAY = fromISODate('2026-12-10') as PlainDate;

const CTX: MailQueryContext = {
  mailbox: (name) => ({ work: 'm-work', trash: 'm-trash', inbox: 'm-inbox' })[name.toLowerCase()] ?? null,
  tag: (name) => `$label_${name.toLowerCase()}`,
  tagKeywords: ['$label_work', '$label_home'],
  timeZone: 'UTC',
  today: TODAY,
};

describe('mail search operators', () => {
  it('finds attachments and mail with none of my tags', () => {
    expect(compileMailText('has:attachment', CTX).filter).toEqual({ hasAttachment: true });
    expect(compileMailText('has:notags', CTX).filter).toEqual({
      operator: 'NOT',
      conditions: [{ operator: 'OR', conditions: [{ hasKeyword: '$label_work' }, { hasKeyword: '$label_home' }] }],
    });
    expect(compileMailText('has:nouserlabels', { ...CTX, tagKeywords: ['$label_work'] }).filter).toEqual({ operator: 'NOT', conditions: [{ hasKeyword: '$label_work' }] });
    // No tags defined: every message has none of them.
    expect(compileMailText('has:notags', { ...CTX, tagKeywords: [] })).toMatchObject({ filter: null, problems: [] });
    expect(compileMailText('has:wings', CTX).problems).toEqual([{ field: 'has', value: 'wings', reason: 'badValue' }]);
  });

  it('reads every operator of the mail search box', () => {
    const and = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
    const not = (...conditions: unknown[]) => ({ operator: 'NOT', conditions });
    expect(compileMailText('from:ana OR (to:ben -is:read)', CTX)).toMatchObject({
      filter: { operator: 'OR', conditions: [{ from: 'ana' }, and({ to: 'ben' }, not({ hasKeyword: '$seen' }))] },
      problems: [],
    });
    expect(compileMailText('header:x-priority=1 list:news', CTX).filter).toEqual(and({ header: ['x-priority', '1'] }, { header: ['List-Id', 'news'] }));
    expect(compileMailText('older_than:7d larger:5M', CTX).filter).toEqual(and({ before: '2026-12-03T00:00:00Z' }, { minSize: 5242880 }));
    expect(compileMailText('sent_after:2026-01-01 -in:trash tag:Work', CTX).filter).toEqual(and({ sentAfter: '2026-01-01T00:00:00Z' }, not({ inMailbox: 'm-trash' }), { hasKeyword: '$label_work' }));
    expect(compileMailText('is:pinned is:answered is:draft cc:c bcc:d body:"good day"', CTX).filter).toEqual(
      and({ hasKeyword: '$pinned' }, { hasKeyword: '$answered' }, { hasKeyword: '$draft' }, { cc: 'c' }, { bcc: 'd' }, { body: '"good day"' }),
    );
  });

  it('knows when the search itself says where to look', () => {
    const known = compileMailText('from:ana in:trash', CTX);
    expect(mentionsFolder(known.node, known.problems)).toBe(true);
    const negated = compileMailText('from:ana -in:trash', CTX);
    expect(mentionsFolder(negated.node, negated.problems)).toBe(false);
    const unknown = compileMailText('in:nowhere', CTX);
    expect(mentionsFolder(unknown.node, unknown.problems)).toBe(false);
    expect(namesFolder('in:anywhere report')).toBe(true);
    expect(namesFolder('report')).toBe(false);
  });
});

describe('where a search looks', () => {
  const account = (id: string, isPrimary = false): MailAccount => ({
    id,
    name: id,
    isPersonal: isPrimary,
    isReadOnly: false,
    isPrimary,
    canSubmit: true,
    maxMailboxDepth: null,
    maxSizeAttachmentsPerEmail: null,
    maxDelayedSend: 0,
  });
  const boxSet = (id: string, list: Mailbox[], status: MailboxSet['status'] = 'ready'): MailboxSet => {
    const byRole = new Map<string, Mailbox>();
    for (const mailbox of list) if (mailbox.role) byRole.set(mailbox.role, mailbox);
    return { account: id, list, byId: new Map(list.map((mailbox) => [mailbox.id, mailbox])), byRole, tree: [], status, stale: false, refresh: () => undefined };
  };
  const mine = boxSet('me', [
    { id: 'in1', name: 'Inbox', role: 'inbox' },
    { id: 'tr1', name: 'Trash', role: 'trash' },
    { id: 'ju1', name: 'Junk', role: 'junk' },
    { id: 'work', name: 'Work' },
  ]);
  const shared = boxSet('team', [{ id: 'in2', name: 'Inbox', role: 'inbox' }]);
  const accounts = [account('me', true), account('team')];
  const sets = new Map([
    ['me', mine],
    ['team', shared],
  ]);
  const settings: ListSettings = {
    conversations: false,
    sort: 'newest',
    sortLevels: [],
    sortEverywhere: false,
    unreadFirst: false,
    pinnedOnTop: false,
    savedSearches: [
      { id: 's1', name: 'Reports', query: 'report' },
      { id: 's2', name: 'Everywhere', query: 'report', scope: 'everything' },
    ],
    tags: [{ keyword: '$label_work', name: 'Work', color: 'blue' }],
  };
  const route = (fields: Partial<MailRoute>): MailRoute => ({ account: null, box: null, view: null, q: '', scope: 'mail', email: null, emailAccount: null, reader: null, compose: null, ...fields });
  const filters = (fields: Partial<MailRoute>, from = sets) => planList(route(fields), accounts, from, settings)?.parts.map((part) => [part.account, part.spec.filter ?? null]);

  it('searches every mailbox (own, shared, group), Junk and Trash left out', () => {
    expect(filters({ q: 'report' })).toEqual([
      ['me', { operator: 'AND', conditions: [{ inMailboxOtherThan: ['ju1', 'tr1'] }, { text: 'report' }] }],
      ['team', { text: 'report' }],
    ]);
    expect(planList(route({ q: 'report' }), accounts, sets, settings)).toMatchObject({ title: t('mail.search.results'), searching: true, role: null });
    expect(filters({ q: 'report', scope: 'everything' })).toEqual([
      ['me', { text: 'report' }],
      ['team', { text: 'report' }],
    ]);
    // The mailbox the person is in comes first.
    expect(filters({ q: 'report', account: 'team' })?.map(([id]) => id)).toEqual(['team', 'me']);
    // It waits for every mailbox's folders.
    expect(filters({ q: 'report' }, new Map([['me', mine]]))).toBeUndefined();
  });

  it('looks only where the folder named is, Trash too', () => {
    expect(filters({ q: 'in:work report' })).toEqual([['me', { operator: 'AND', conditions: [{ inMailbox: 'work' }, { text: 'report' }] }]]);
    expect(filters({ q: 'in:trash' })).toEqual([['me', { inMailbox: 'tr1' }]]);
    expect(filters({ q: 'in:inbox report' })).toEqual([
      ['me', { operator: 'AND', conditions: [{ inMailbox: 'in1' }, { text: 'report' }] }],
      ['team', { operator: 'AND', conditions: [{ inMailbox: 'in2' }, { text: 'report' }] }],
    ]);
  });

  it('searches one folder, or within a view, in its own mailbox', () => {
    expect(filters({ q: 'report', box: 'work', scope: 'folder' })).toEqual([['me', { operator: 'AND', conditions: [{ inMailbox: 'work' }, { text: 'report' }] }]]);
    expect(filters({ q: 'report', view: 'tag:$label_work' })).toEqual([['me', { operator: 'AND', conditions: [{ hasKeyword: '$label_work' }, { text: 'report' }] }]]);
  });

  it('keeps a saved search where it was saved to look', () => {
    expect(filters({ view: 'saved:s1' })).toEqual([['me', { operator: 'AND', conditions: [{ inMailboxOtherThan: ['ju1', 'tr1'] }, { text: 'report' }] }]]);
    expect(filters({ view: 'saved:s2' })).toEqual([['me', { text: 'report' }]]);
  });
});

describe('search options form', () => {
  it('reads the terms it has fields for and keeps the rest as typed', () => {
    const form = readFilters('report "q3 plan" from:ana to:"Bo Lee" is:unread has:attachment newer_than:7d larger:5MB in:work list:team -from:spam (a OR b)', TODAY);
    expect(form).toEqual({
      ...EMPTY_FORM,
      words: 'report "q3 plan"',
      from: 'ana',
      to: 'Bo Lee',
      unread: true,
      attachment: true,
      date: '7d',
      size: 'larger',
      sizeValue: '5MB',
      folder: 'work',
      rest: 'list:team -from:spam (a OR b)',
    });
  });

  it('writes the same query back', () => {
    const text = 'report from:ana to:"Bo Lee" is:unread is:starred has:attachment has:notags newer_than:30d smaller:1MB in:work list:team';
    expect(writeFilters(readFilters(text, TODAY))).toBe(text);
    expect(writeFilters(EMPTY_FORM)).toBe('');
  });

  it('reads and writes dates as presets or a custom range', () => {
    expect(readFilters('after:today', TODAY)).toMatchObject({ date: 'today', rest: '' });
    expect(readFilters('on:2026-03-04', TODAY)).toMatchObject({ date: 'custom', after: '2026-03-04', before: '2026-03-04' });
    // before: means "up to the day before"; > means "from the day after".
    expect(readFilters('after:>2026-03-04 before:2026-03-10', TODAY)).toMatchObject({ date: 'custom', after: '2026-03-05', before: '2026-03-09' });
    expect(writeFilters({ ...EMPTY_FORM, date: 'custom', after: '2026-03-05', before: '2026-03-09' })).toBe('after:2026-03-05 before:<=2026-03-09');
    expect(writeFilters({ ...EMPTY_FORM, date: 'custom', after: '2026-03-05', before: '2026-03-05' })).toBe('on:2026-03-05');
    expect(writeFilters({ ...EMPTY_FORM, date: 'custom', after: '', before: '2026-03-05' })).toBe('before:<=2026-03-05');
    expect(writeFilters({ ...EMPTY_FORM, date: 'today' })).toBe('after:today');
    expect(writeFilters({ ...EMPTY_FORM, date: '1y' })).toBe('newer_than:1y');
    // A second date term the form can't hold stays as typed.
    expect(readFilters('newer_than:7d newer_than:30d', TODAY)).toMatchObject({ date: '7d', rest: 'newer_than:30d' });
    // Round trip of a custom range keeps meaning.
    const range = writeFilters(readFilters('after:2026-03-05 before:<=2026-03-09', TODAY));
    expect(range).toBe('after:2026-03-05 before:<=2026-03-09');
  });

  it('turns a flag on and off', () => {
    expect(toggleFlag('report', 'unread', true, TODAY)).toBe('report is:unread');
    expect(toggleFlag('report is:unread', 'unread', false, TODAY)).toBe('report');
    expect(toggleFlag('report -is:unread', 'starred', true, TODAY)).toBe('report is:starred -is:unread');
  });

  it('quotes what needs quotes', () => {
    expect(writeFilters({ ...EMPTY_FORM, from: 'Ana Lee', folder: 'Work/Q3 plans', subject: 'hello' })).toBe('from:"Ana Lee" subject:hello in:"Work/Q3 plans"');
  });
});

describe('recent and saved searches', () => {
  it('keeps recent searches newest first, once each, up to the limit', () => {
    expect(withRecent(['a', 'b'], '  b  ')).toEqual(['b', 'a']);
    expect(withRecent(['a'], 'from:ana   report')).toEqual(['from:ana report', 'a']);
    expect(withRecent(['a'], '   ')).toEqual(['a']);
    const many = Array.from({ length: RECENT_LIMIT }, (_, index) => `q${index}`);
    expect(withRecent(many, 'new')).toHaveLength(RECENT_LIMIT);
    expect(withRecent(many, 'new')[0]).toBe('new');
  });

  it('names searches, keeps their scope and makes rule links', () => {
    expect(nameFor('  from:ana   is:unread ')).toBe('from:ana is:unread');
    expect(nameFor('x'.repeat(60))).toHaveLength(40);
    expect(savedScope('everything')).toBe('everything');
    expect(savedScope('mail')).toBeUndefined();
    expect(savedScope('folder')).toBeUndefined();
    expect(ruleUrl(' from:ana has:attachment ')).toBe('/mail/settings/rules?new=from%3Aana%20has%3Aattachment');
  });
});

describe('highlighted snippets', () => {
  it('splits the server snippet at its marks, as text', () => {
    expect(parseHighlight('The <mark>Q3</mark> plan &amp; <mark>budget</mark>&#39;s')).toEqual([
      { text: 'The ', hit: false },
      { text: 'Q3', hit: true },
      { text: ' plan & ', hit: false },
      { text: 'budget', hit: true },
      { text: "'s", hit: false },
    ]);
    // Markup other than <mark> never becomes markup.
    expect(parseHighlight('<b>x</b> <mark>&lt;script&gt;</mark>')).toEqual([
      { text: 'x ', hit: false },
      { text: '<script>', hit: true },
    ]);
    expect(parseHighlight('nothing marked')).toBeNull();
    expect(parseHighlight(null)).toBeNull();
  });

  it('asks only for searches with words', () => {
    expect(searchesText({ operator: 'AND', conditions: [{ inMailboxOtherThan: ['x'] }, { text: 'report' }] })).toBe(true);
    expect(searchesText({ operator: 'AND', conditions: [{ inMailbox: 'x' }, { from: 'ana' }] })).toBe(false);
    expect(searchesText({ operator: 'NOT', conditions: [{ text: 'report' }] })).toBe(false);
    expect(searchesText({ subject: 'hi' })).toBe(true);
    expect(searchesText(null)).toBe(false);
  });
});
