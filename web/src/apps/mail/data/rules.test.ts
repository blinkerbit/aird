import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_ACTIONS, EMPTY_CONDITIONS, type MailRule, type RuleActions, type RuleCondition } from '../query/rules';
import { countMatches, runOnExisting, type RunScope } from './rules';
import type { Email } from './types';

// The engine as far as running a rule needs it: the ids a search finds, the
// messages it has, and the changes sent to it.
const fake = vi.hoisted(() => ({ found: [] as string[], totals: [] as unknown[], filters: [] as unknown[], emails: new Map<string, unknown>(), changes: [] as unknown[] }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    jmap: (calls: readonly [string, { filter: unknown }][]) => {
      fake.filters.push(...calls.map((call) => call[1].filter));
      // A count answers each call with the next total; a search with the ids found.
      if (fake.totals.length) return Promise.resolve(calls.map(() => ({ total: fake.totals.shift() })));
      return Promise.resolve([{ ids: fake.found }]);
    },
    change: (request: unknown) => {
      fake.changes.push(request);
      return { done: Promise.resolve({ created: {} }), undo: () => Promise.resolve() };
    },
  }),
}));

vi.mock('./load', () => ({
  loadRecords: (_where: unknown, ids: readonly string[]) => Promise.resolve(new Map(ids.filter((id) => fake.emails.has(id)).map((id) => [id, fake.emails.get(id)]))),
}));

const EMAILS: Email[] = [
  { id: 'e1', mailboxIds: { inbox: true }, keywords: { $label_x: true, $seen: true } },
  { id: 'e2', mailboxIds: { archive: true }, keywords: { $label_x: true } },
  { id: 'e3', mailboxIds: { work: true, inbox: true }, keywords: { $label_x: true, $flagged: true } },
];

beforeEach(() => {
  fake.found = ['e1', 'e2', 'e3'];
  fake.totals.length = 0;
  fake.filters.length = 0;
  fake.emails.clear();
  for (const email of EMAILS) fake.emails.set(email.id, email);
  fake.changes.length = 0;
});

const LABELLED: RuleCondition = { '@type': 'Keyword', keywords: { $label_x: true } };
const rule = (actions: Partial<RuleActions>, condition: RuleCondition = LABELLED): MailRule => ({
  id: 'r1',
  name: 'X',
  isEnabled: true,
  position: 0,
  conditions: { ...EMPTY_CONDITIONS, matchAll: { '0': condition } },
  actions: { ...EMPTY_ACTIONS, ...actions },
});
const EVERYWHERE: RunScope = { folder: null, skip: ['trash'], trash: 'trash' };
/** The updates sent, one per change. */
const updates = () => fake.changes.map((change) => (change as { update: unknown }).update);

describe('runOnExisting', () => {
  it('moves, copies and changes keywords on matching mail outside the skipped folders', async () => {
    const actions = { addKeywords: { $flagged: true }, removeKeywords: { $seen: true }, moveTo: { archive: true }, copyTo: { work: true } } as const;
    const result = await runOnExisting('a1', rule(actions), EVERYWHERE, 'Run');
    expect(result).toMatchObject({ matched: 3, changed: 3 });
    expect(result.done?.count).toBe(3);
    expect(fake.filters).toEqual([{ operator: 'AND', conditions: [{ hasKeyword: '$label_x' }, { inMailboxOtherThan: ['trash'] }] }]);
    expect(fake.changes).toEqual([
      {
        source: 'jmap',
        account: 'a1',
        type: 'Email',
        label: 'Run',
        update: {
          e1: { 'keywords/$flagged': true, 'keywords/$seen': null, mailboxIds: { archive: true, work: true } },
          e2: { 'keywords/$flagged': true },
          e3: { mailboxIds: { archive: true, work: true } },
        },
      },
    ]);
  });

  it('deletes to Trash from one folder', async () => {
    fake.found = ['e1', 'e3'];
    const result = await runOnExisting('a1', rule({ discard: true, moveTo: { work: true } }), { folder: 'inbox', skip: [], trash: 'trash' }, 'Run');
    expect(result).toMatchObject({ matched: 2, changed: 2 });
    expect(fake.filters).toEqual([{ operator: 'AND', conditions: [{ hasKeyword: '$label_x' }, { inMailbox: 'inbox' }] }]);
    expect(updates()).toEqual([{ e1: { mailboxIds: { trash: true } }, e3: { mailboxIds: { trash: true } } }]);
  });

  it('copies without moving, also when Delete has no Trash to go to', async () => {
    expect(await runOnExisting('a1', rule({ copyTo: { work: true } }), EVERYWHERE, 'Run')).toMatchObject({ matched: 3, changed: 2 });
    expect(await runOnExisting('a1', rule({ discard: true, copyTo: { archive: true } }), { ...EVERYWHERE, trash: null }, 'Run')).toMatchObject({ matched: 3, changed: 2 });
    expect(updates()).toEqual([
      { e1: { 'mailboxIds/work': true }, e2: { 'mailboxIds/work': true } },
      { e1: { 'mailboxIds/archive': true }, e3: { 'mailboxIds/archive': true } },
    ]);
  });

  it('keeps a message already where the rule moves it', async () => {
    fake.found = ['e2', 'gone'];
    expect(await runOnExisting('a1', rule({ moveTo: { archive: true } }), EVERYWHERE, 'Run')).toEqual({ matched: 2, changed: 0, done: null });
    expect(fake.changes).toEqual([]);
  });

  it('says when nothing matches or nothing changes, and refuses rules it cannot search for', async () => {
    expect(await runOnExisting('a1', rule({ addKeywords: { $label_x: true } }), EVERYWHERE, 'Run')).toEqual({ matched: 3, changed: 0, done: null });
    fake.found = [];
    expect(await runOnExisting('a1', rule({ addKeywords: { $flagged: true } }), EVERYWHERE, 'Run')).toEqual({ matched: 0, changed: 0, done: null });
    expect(fake.changes).toEqual([]);
    await expect(runOnExisting('a1', rule({}, { '@type': 'Importance', level: 'high' }), EVERYWHERE, 'Run')).rejects.toThrow('unsearchable');
  });
});

describe('countMatches', () => {
  it('counts each searchable rule outside the skipped folders, sixteen to a request', async () => {
    const rules = Array.from({ length: 18 }, (_, index) => ({ ...rule({}), id: `r${index}` }));
    rules[1] = { ...rule({}, { '@type': 'Importance', level: 'high' }), id: 'r1' };
    fake.totals.push(...Array.from({ length: 16 }, (_, index) => index), 'many');
    const counts = await countMatches('a1', rules, ['trash']);
    expect([...counts]).toEqual([['r1', null], ...rules.filter((item) => item.id !== 'r1').map((item, index) => [item.id, index === 16 ? null : index])]);
    expect(fake.filters).toHaveLength(17);
    expect(fake.filters[0]).toEqual({ operator: 'AND', conditions: [{ hasKeyword: '$label_x' }, { inMailboxOtherThan: ['trash'] }] });
  });
});
