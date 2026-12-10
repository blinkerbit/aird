import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markJunk, moveTo, setKeywords, type Scope } from './mutate';
import type { Email, Mailbox } from './types';

// The engine as far as these changes need it: messages it has, and the
// changes sent to it.
const fake = vi.hoisted(() => ({ emails: new Map<string, unknown>(), changes: [] as unknown[] }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    change: (request: unknown) => {
      fake.changes.push(request);
      return { done: Promise.resolve({ created: {} }), undo: () => Promise.resolve() };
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
