// Mail in the command bar: every mail account is asked (own first), Junk and
// Trash left out unless the search names a folder, accounts without a folder
// named are skipped, and words in any language go to the server as typed.
import { describe, expect, it } from 'vitest';
import { t } from '@shell';
import { buildTree, type MailboxSet } from './data/mailboxes';
import type { Mailbox } from './data/types';
import { compileMailText } from './query/jmap';
import { accountFilter, mailAccounts, searchInMailHit, searchPlan } from './search';

const MAIL = 'urn:ietf:params:jmap:mail';

function setOf(account: string, list: Mailbox[]): MailboxSet {
  return {
    account,
    list,
    byId: new Map(list.map((box) => [box.id, box])),
    byRole: new Map(list.filter((box) => box.role).map((box) => [box.role ?? '', box])),
    tree: buildTree(list),
    status: 'ready',
    stale: false,
    refresh: () => undefined,
  };
}

const OWN = setOf('me', [
  { id: 'in', name: 'Inbox', role: 'inbox' },
  { id: 'ju', name: 'Junk', role: 'junk' },
  { id: 'tr', name: 'Trash', role: 'trash' },
  { id: 'wk', name: 'Work' },
]);
const SHARED = setOf('team', [{ id: 'tin', name: 'Inbox', role: 'inbox' }]);
const SETS = new Map([
  ['me', OWN],
  ['team', SHARED],
]);

describe('mail in the command bar', () => {
  it('asks every mail account, their own first', () => {
    const session = {
      primaryAccounts: { [MAIL]: 'me' },
      accounts: {
        team: { name: 'Team', isPersonal: false, isReadOnly: false, accountCapabilities: { [MAIL]: {} } },
        files: { name: 'Files', isPersonal: true, isReadOnly: false, accountCapabilities: {} },
        me: { name: 'Me', isPersonal: true, isReadOnly: false, accountCapabilities: { [MAIL]: {} } },
      },
    };
    expect(mailAccounts(session)).toEqual(['me', 'team']);
  });

  it('leaves Junk and Trash out unless the search names a folder', () => {
    expect(accountFilter('report', OWN, [])).toEqual({ operator: 'AND', conditions: [{ inMailboxOtherThan: ['ju', 'tr'] }, { text: 'report' }] });
    expect(accountFilter('report in:trash', OWN, [])).toEqual({ operator: 'AND', conditions: [{ text: 'report' }, { inMailbox: 'tr' }] });
  });

  it('skips a mailbox without the folder named, and searches the words as typed when it can’t use a term', () => {
    expect(searchPlan('in:work report', ['me', 'team'], [], SETS).map((ask) => ask.account)).toEqual(['me']);
    expect(searchPlan('in:nowhere', ['me', 'team'], [], SETS)).toEqual([{ account: 'me', filter: { text: 'in:nowhere' } }]);
    expect(accountFilter('has:wings', undefined, [])).toEqual({ text: 'has:wings' });
  });

  it('opens the whole search in Mail from its first row', () => {
    const hit = searchInMailHit('from:ana');
    expect(hit.title).toBe(t('mail.search.inMail', { query: 'from:ana' }));
    expect(new URL(hit.ref.url ?? '/', 'https://mail.test').searchParams.get('q')).toBe('from:ana');
  });
});

describe('words in any language', () => {
  it('sends words and phrases in any script to the server as typed', () => {
    expect(compileMailText('நன்றி', { mailbox: () => null, tag: (name) => name }).filter).toEqual({ text: 'நன்றி' });
    // A phrase keeps its quotes, so the server matches the words together.
    expect(compileMailText('"शुभ दिन"', { mailbox: () => null, tag: (name) => name }).filter).toEqual({ text: '"शुभ दिन"' });
    expect(compileMailText('subject:报告', { mailbox: () => null, tag: (name) => name }).filter).toEqual({ subject: '报告' });
    // A language prefix (ta: for Tamil) goes to the server with the word, which stems it in that language.
    expect(compileMailText('ta:வணக்கம்', { mailbox: () => null, tag: (name) => name })).toMatchObject({ filter: { text: 'ta:வணக்கம்' }, problems: [] });
  });

  it('looks for every word, and for words starting with what ends in *', () => {
    expect(compileMailText('budget report*', { mailbox: () => null, tag: (name) => name }).filter).toEqual({ operator: 'AND', conditions: [{ text: 'budget' }, { text: 'report*' }] });
  });
});
