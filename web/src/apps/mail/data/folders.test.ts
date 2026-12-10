// Folders nest up to the server's depth (10 when it doesn't say), never inside
// themselves; moving one renumbers its new siblings so the order shows the
// same everywhere; sharing sends rights per person; marking a folder read
// takes its subfolders when asked; untagging and emptying can be undone.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markAllRead, emptyIntoTrash, retag, untagEverywhere } from '../sidebar/tagwork';
import { DEFAULT_MAX_DEPTH, folderDepth, markFolderRead, moveProblem, placeFolder, presetOf, rightsOf, setSharing, subtreeHeight } from './folders';
import type { Mailbox } from './types';

// The engine as far as folder work needs it: queries answer from `found`, changes are kept.
const fake = vi.hoisted(() => ({ changes: [] as Record<string, unknown>[], queries: [] as unknown[], found: new Map<string, string[]>() }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    change: (request: Record<string, unknown>) => {
      fake.changes.push(request);
      return { done: Promise.resolve({}), undo: () => Promise.resolve() };
    },
    jmap: (calls: readonly (readonly [string, Record<string, unknown>])[]) => {
      const args = calls[0]?.[1] ?? {};
      fake.queries.push(args.filter);
      return Promise.resolve([{ ids: fake.found.get(String(args.accountId)) ?? [] }]);
    },
  }),
}));

beforeEach(() => {
  fake.changes.length = 0;
  fake.queries.length = 0;
  fake.found.clear();
});

/** a > b > c > d, and e beside a. */
const LIST: Mailbox[] = [
  { id: 'inbox', name: 'Inbox', role: 'inbox', parentId: null },
  { id: 'a', name: 'A', parentId: null, sortOrder: 10 },
  { id: 'b', name: 'B', parentId: 'a', sortOrder: 0 },
  { id: 'c', name: 'C', parentId: 'b', sortOrder: 0 },
  { id: 'd', name: 'D', parentId: 'c', sortOrder: 0 },
  { id: 'e', name: 'E', parentId: null, sortOrder: 10 },
  { id: 'f', name: 'F', parentId: null, sortOrder: 20 },
];
const byId = new Map(LIST.map((box) => [box.id, box]));
const box = (id: string): Mailbox => {
  const found = byId.get(id);
  if (!found) throw new Error(`no folder ${id}`);
  return found;
};

describe('nesting folders', () => {
  it('knows how deep a folder sits and how deep its subfolders go', () => {
    expect(folderDepth('a', byId)).toBe(1);
    expect(folderDepth('d', byId)).toBe(4);
    expect(folderDepth(null, byId)).toBe(0);
    expect(subtreeHeight('a', LIST)).toBe(4);
    expect(subtreeHeight('d', LIST)).toBe(1);
  });

  it('nests ten levels deep unless the server says otherwise, never inside itself', () => {
    expect(DEFAULT_MAX_DEPTH).toBe(10);
    expect(moveProblem(box('e'), 'd', LIST, null)).toBeNull();
    expect(moveProblem(box('e'), 'd', LIST, 4)).toBe('tooDeep');
    expect(moveProblem(box('a'), 'e', LIST, 4)).toBe('tooDeep');
    expect(moveProblem(box('a'), 'e', LIST, 5)).toBeNull();
    expect(moveProblem(box('a'), 'c', LIST, null)).toBe('itself');
    expect(moveProblem(box('a'), 'a', LIST, null)).toBe('itself');
    expect(moveProblem(box('d'), null, LIST, null)).toBeNull();
  });
});

describe('moving a folder', () => {
  it('puts it among its new siblings, numbering them so the order holds everywhere', () => {
    placeFolder('acc', box('d'), null, 1, LIST, 'Moved D');
    expect(fake.changes).toHaveLength(1);
    expect(fake.changes[0]).toMatchObject({ account: 'acc', type: 'Mailbox', label: 'Moved D' });
    // Top level was A(10), E(10), F(20): A, D, E, F; role folders keep their place.
    expect(fake.changes[0]?.update).toEqual({ d: { sortOrder: 20, parentId: null }, e: { sortOrder: 30 }, f: { sortOrder: 40 } });
  });

  it('changes nothing when it is already there', () => {
    const list: Mailbox[] = [
      { id: 'x', name: 'X', parentId: null, sortOrder: 10 },
      { id: 'y', name: 'Y', parentId: null, sortOrder: 20 },
    ];
    const done = placeFolder('acc', { id: 'y', name: 'Y', parentId: null, sortOrder: 20 }, null, 1, list, 'Moved Y');
    expect(done.handles).toHaveLength(0);
    expect(fake.changes).toHaveLength(0);
  });
});

describe('sharing a folder', () => {
  it('knows read only, read & write and manage, and anything else as custom', () => {
    expect(rightsOf('read')).toMatchObject({ mayReadItems: true, maySetSeen: true, mayAddItems: false, mayShare: false });
    expect(presetOf(rightsOf('read'))).toBe('read');
    expect(presetOf(rightsOf('write'))).toBe('write');
    expect(presetOf(rightsOf('manage'))).toBe('manage');
    expect(presetOf({ mayReadItems: true, mayDelete: true })).toBe('custom');
    expect(presetOf({})).toBe('custom');
  });

  it('sends each person’s rights, and null for someone taken off', () => {
    setSharing('acc', 'work', { ben: rightsOf('read'), cleo: null }, 'Shared Work');
    expect(fake.changes[0]).toMatchObject({ type: 'Mailbox', label: 'Shared Work' });
    expect(fake.changes[0]?.update).toEqual({ work: { 'shareWith/ben': rightsOf('read'), 'shareWith/cleo': null } });
  });
});

describe('work on all of a folder’s mail', () => {
  it('marks a folder and its subfolders read', async () => {
    fake.found.set('acc', ['m1', 'm2']);
    await markFolderRead('acc', ['a', 'b'], 'Marked read');
    expect(fake.queries[0]).toEqual({
      operator: 'AND',
      conditions: [{ operator: 'OR', conditions: [{ inMailbox: 'a' }, { inMailbox: 'b' }] }, { notKeyword: '$seen' }],
    });
    expect(fake.changes[0]?.update).toEqual({ m1: { 'keywords/$seen': true }, m2: { 'keywords/$seen': true } });
  });

  it('marks read and back to unread the same messages', async () => {
    fake.found.set('acc', ['m1']);
    const { count, undo } = await markAllRead('acc', { hasKeyword: 'work' }, 'Marked read');
    expect(count).toBe(1);
    undo();
    expect(fake.changes.map((change) => change.update)).toEqual([{ m1: { 'keywords/$seen': true } }, { m1: { 'keywords/$seen': null } }]);
  });

  it('takes a tag off every mailbox’s mail, and puts it back on the same messages', async () => {
    fake.found.set('acc', ['m1']).set('group', ['g1', 'g2']);
    const touched = await untagEverywhere([{ id: 'acc' }, { id: 'group' }, { id: 'empty' }], 'client', 'Untag');
    expect([...touched.keys()]).toEqual(['acc', 'group']);
    retag(touched, 'client', 'Retag');
    expect(fake.changes.map((change) => [change.account, change.update])).toEqual([
      ['acc', { m1: { 'keywords/client': null } }],
      ['group', { g1: { 'keywords/client': null }, g2: { 'keywords/client': null } }],
      ['acc', { m1: { 'keywords/client': true } }],
      ['group', { g1: { 'keywords/client': true }, g2: { 'keywords/client': true } }],
    ]);
  });

  it('empties a folder into Trash and back', async () => {
    fake.found.set('acc', ['m1']);
    const { count, undo } = await emptyIntoTrash('acc', 'work', 'trash', 'Emptied');
    expect(count).toBe(1);
    undo();
    expect(fake.changes.map((change) => change.update)).toEqual([{ m1: { 'mailboxIds/work': null, 'mailboxIds/trash': true } }, { m1: { 'mailboxIds/trash': null, 'mailboxIds/work': true } }]);
  });
});
