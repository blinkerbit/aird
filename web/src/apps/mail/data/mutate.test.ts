import { beforeEach, describe, expect, it, vi } from 'vitest';
import { destroyEmails, markJunk, moveTo, originsOf, restoreFromTrash, restorePatch, setKeywords, transferTo, type Scope } from './mutate';
import type { Email, Mailbox } from './types';

// The engine as far as these changes need it: messages it has, and the
// changes sent to it.
const fake = vi.hoisted(() => ({ emails: new Map<string, unknown>(), changes: [] as unknown[], calls: [] as unknown[] }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    change: (request: unknown) => {
      fake.changes.push(request);
      return { done: Promise.resolve({ created: {} }), undo: () => Promise.resolve() };
    },
    // Email/copy: each message copied gets the id "copy-<id>".
    jmap: (calls: readonly (readonly [string, Record<string, unknown>])[]) => {
      fake.calls.push(calls);
      const create = (calls[0]?.[1].create ?? {}) as Record<string, { id: string }>;
      return Promise.resolve([{ created: Object.fromEntries(Object.entries(create).map(([key, item]) => [key, { id: `copy-${item.id}` }])) }]);
    },
  }),
}));

vi.mock('./load', () => ({
  loadRecords: (_where: unknown, ids: readonly string[]) => Promise.resolve(new Map(ids.filter((id) => fake.emails.has(id)).map((id) => [id, fake.emails.get(id)]))),
  loadConversations: () => Promise.reject(new Error('conversations are off in these tests')),
}));

const BOXES: Mailbox[] = [
  { id: 'inbox', name: 'Inbox', role: 'inbox' },
  { id: 'sent', name: 'Sent', role: 'sent' },
  { id: 'drafts', name: 'Drafts', role: 'drafts' },
  { id: 'junk', name: 'Junk', role: 'junk' },
  { id: 'archive', name: 'Archive', role: 'archive' },
  { id: 'work', name: 'Work' },
];
const byId = new Map(BOXES.map((box) => [box.id, box]));
const byRole = new Map(BOXES.filter((box) => box.role).map((box) => [box.role ?? '', box]));

const EMAILS: Email[] = [
  { id: 'e1', mailboxIds: { inbox: true }, keywords: {} },
  { id: 'e2', mailboxIds: { inbox: true, work: true }, keywords: { $seen: true } },
  { id: 'e3', mailboxIds: { sent: true, work: true }, keywords: {} },
  { id: 'e4', mailboxIds: { archive: true }, keywords: { $junk: true } },
  { id: 'e5', mailboxIds: { drafts: true, inbox: true }, keywords: { $notjunk: true } },
  { id: 'e6', mailboxIds: { junk: true, old: false }, keywords: { $junk: true } },
];

beforeEach(() => {
  fake.emails.clear();
  for (const email of EMAILS) fake.emails.set(email.id, email);
  fake.changes.length = 0;
  fake.calls.length = 0;
});

const scope = (ids: string[], folder: string | null): Scope => ({ account: 'a1', ids, conversations: false, folder });
/** The updates sent, one per change. */
const updates = () => fake.changes.map((change) => (change as { update: unknown }).update);

describe('moveTo', () => {
  it('moves messages out of the folder being looked at only', async () => {
    const done = await moveTo(scope(['e1', 'e2', 'e4', 'gone'], 'inbox'), 'archive', 'Move', byId);
    expect(done.count).toBe(2);
    expect(fake.changes).toEqual([
      {
        source: 'jmap',
        account: 'a1',
        type: 'Email',
        label: 'Move',
        update: {
          e1: { 'mailboxIds/archive': true, 'mailboxIds/inbox': null },
          e2: { 'mailboxIds/archive': true, 'mailboxIds/inbox': null },
        },
      },
    ]);
  });

  it('moves search results out of every folder but Sent and Drafts', async () => {
    const done = await moveTo(scope(['e2', 'e3', 'e5', 'e6'], null), 'archive', 'Move', byId);
    expect(done.count).toBe(4);
    expect(updates()).toEqual([
      {
        e2: { 'mailboxIds/archive': true, 'mailboxIds/inbox': null, 'mailboxIds/work': null },
        e3: { 'mailboxIds/archive': true, 'mailboxIds/work': null },
        e5: { 'mailboxIds/archive': true, 'mailboxIds/inbox': null },
        e6: { 'mailboxIds/archive': true, 'mailboxIds/junk': null },
      },
    ]);
  });

  it('copies, and sets keywords along the way', async () => {
    const done = await moveTo(scope(['e1', 'e2', 'e4'], 'inbox'), 'work', 'Copy', byId, { copy: true, keywords: { $seen: true, $flagged: false } });
    // e2 is in Work and read already: nothing to change.
    expect(done.count).toBe(2);
    expect(updates()).toEqual([
      {
        e1: { 'mailboxIds/work': true, 'keywords/$seen': true },
        e4: { 'mailboxIds/work': true, 'keywords/$seen': true },
      },
    ]);
  });

  it('sends nothing when nothing changes', async () => {
    const done = await moveTo(scope(['e4'], 'archive'), 'archive', 'Move', byId);
    expect(done.count).toBe(0);
    expect(fake.changes).toEqual([]);
  });
});

describe('markJunk', () => {
  it('moves to Junk and back, training the filter', async () => {
    const junk = await markJunk(scope(['e1', 'e4'], null), true, byRole, byId, 'Spam');
    expect(junk?.count).toBe(2);
    const back = await markJunk(scope(['e6'], 'junk'), false, byRole, byId, 'Not spam');
    expect(back?.count).toBe(1);
    expect(updates()).toEqual([
      {
        e1: { 'mailboxIds/junk': true, 'mailboxIds/inbox': null, 'keywords/$junk': true },
        e4: { 'mailboxIds/junk': true, 'mailboxIds/archive': null },
      },
      { e6: { 'mailboxIds/inbox': true, 'mailboxIds/junk': null, 'keywords/$junk': null, 'keywords/$notjunk': true } },
    ]);
    expect(await markJunk(scope(['e1'], null), true, new Map(), byId, 'Spam')).toBeNull();
  });
});

describe('setKeywords', () => {
  it('turns each keyword on or off where it is not so already', async () => {
    const done = await setKeywords(scope(['e1', 'e2', 'e4'], null), { $seen: true, $junk: false }, 'Tags');
    expect(done.count).toBe(2);
    expect(updates()).toEqual([{ e1: { 'keywords/$seen': true }, e4: { 'keywords/$seen': true, 'keywords/$junk': null } }]);
  });
});

describe('deleting and restoring', () => {
  it('notes the folders mail leaves for Trash, so Restore can put it back', async () => {
    await moveTo(scope(['e1', 'e2'], 'inbox'), 'trash', 'Delete', byId, { remember: true });
    await moveTo(scope(['e3'], null), 'trash', 'Delete', byId, { remember: true });
    expect(updates()).toEqual([
      {
        e1: { 'mailboxIds/trash': true, 'mailboxIds/inbox': null, 'keywords/$aird.from.inbox': true },
        e2: { 'mailboxIds/trash': true, 'mailboxIds/inbox': null, 'keywords/$aird.from.inbox': true },
      },
      // From search results it leaves every folder but Sent.
      { e3: { 'mailboxIds/trash': true, 'mailboxIds/work': null, 'keywords/$aird.from.work': true } },
    ]);
  });

  it('drops the notes when mail moves on (and "back from snooze" with them)', async () => {
    fake.emails.set('t1', { id: 't1', mailboxIds: { trash: true }, keywords: { '$aird.from.work': true, $wassnoozed: true, $seen: true } });
    await moveTo(scope(['t1'], 'trash'), 'archive', 'Archive', byId);
    expect(updates()).toEqual([{ t1: { 'mailboxIds/archive': true, 'mailboxIds/trash': null, 'keywords/$aird.from.work': null, 'keywords/$wassnoozed': null } }]);
  });

  it('restores to the folders noted, or to the Inbox when they are gone', async () => {
    const email: Email = { id: 't1', mailboxIds: { trash: true }, keywords: { '$aird.from.work': true, '$aird.from.gone': true, $seen: true } };
    expect(originsOf(email)).toEqual(['work', 'gone']);
    expect(restorePatch(email, 'trash', 'inbox', (id) => byId.has(id))).toEqual({
      'mailboxIds/work': true,
      'mailboxIds/trash': null,
      'keywords/$aird.from.work': null,
      'keywords/$aird.from.gone': null,
    });
    expect(restorePatch({ id: 't2', mailboxIds: { trash: true }, keywords: {} }, 'trash', 'inbox', () => false)).toEqual({ 'mailboxIds/inbox': true, 'mailboxIds/trash': null });
    fake.emails.set('t1', email);
    const done = await restoreFromTrash(scope(['t1', 'e1'], null), 'trash', 'inbox', byId, 'Restore');
    // e1 isn't in Trash: left alone.
    expect(done.count).toBe(1);
    expect(updates()).toEqual([{ t1: { 'mailboxIds/work': true, 'mailboxIds/trash': null, 'keywords/$aird.from.work': null, 'keywords/$aird.from.gone': null } }]);
  });

  it('holds a deletion for good a moment, and Undo works only until it is sent', () => {
    const before = Date.now();
    const done = destroyEmails('a1', ['e1', 'e2'], 'Delete forever', 5000);
    expect(fake.changes).toEqual([{ source: 'jmap', account: 'a1', type: 'Email', destroy: ['e1', 'e2'], label: 'Delete forever', holdMs: 5000 }]);
    expect(done.until).toBeGreaterThanOrEqual(before + 5000);
    expect(done.until).toBeLessThanOrEqual(Date.now() + 5000);
  });
});

describe('report phishing', () => {
  it('is junk, said louder', async () => {
    await markJunk(scope(['e1'], 'inbox'), true, byRole, byId, 'Phishing', true);
    expect(updates()).toEqual([{ e1: { 'mailboxIds/junk': true, 'mailboxIds/inbox': null, 'keywords/$junk': true, 'keywords/$phishing': true } }]);
  });
});

describe('transferTo', () => {
  it('copies into another mailbox with tags but without notes, and Undo takes the copies back', async () => {
    fake.emails.set('n1', { id: 'n1', mailboxIds: { inbox: true }, keywords: { $seen: true, '$aird.from.work': true, $label_x: true } });
    const done = await transferTo(scope(['n1', 'e1'], 'inbox'), 'b1', 'box9', false, 'Copy');
    expect(done.count).toBe(2);
    expect(fake.calls).toEqual([
      [
        [
          'Email/copy',
          {
            fromAccountId: 'a1',
            accountId: 'b1',
            create: { c0: { id: 'n1', mailboxIds: { box9: true }, keywords: { $seen: true, $label_x: true } }, c1: { id: 'e1', mailboxIds: { box9: true }, keywords: {} } },
            onSuccessDestroyOriginal: false,
          },
        ],
      ],
    ]);
    await done.undo();
    expect(fake.changes).toEqual([{ source: 'jmap', account: 'b1', type: 'Email', destroy: ['copy-n1', 'copy-e1'], label: 'Copy' }]);
  });

  it('moves by copying and removing the originals; Undo moves them home', async () => {
    const done = await transferTo(scope(['e2'], 'inbox'), 'b1', 'box9', true, 'Move');
    expect((fake.calls[0] as [string, { onSuccessDestroyOriginal: boolean }][])[0]?.[1].onSuccessDestroyOriginal).toBe(true);
    await done.undo();
    expect(fake.calls[1]).toEqual([
      ['Email/copy', { fromAccountId: 'b1', accountId: 'a1', create: { c0: { id: 'copy-e2', mailboxIds: { inbox: true, work: true }, keywords: { $seen: true } } }, onSuccessDestroyOriginal: true }],
    ]);
  });
});
