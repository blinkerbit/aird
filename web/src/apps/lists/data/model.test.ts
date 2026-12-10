import { describe, expect, it } from 'vitest';
import type { ItemRecord, Updates } from './model';
import { branchEnd, groupLists, indent, moveDown, moveTo, moveUp, orphans, outdent, slotAfter, sortItems, toItem, visibleRows } from './model';

let made = 0;
function item(id: string, depth: number, extra: Partial<ItemRecord> = {}): ItemRecord {
  made += 1;
  return toItem({ id, depth, text: id, order: `k${String(made).padStart(3, '0')}`, createdAt: '2026-12-01', ...extra }, 'L');
}

/** Apply updates and sort again, as the engine and server would. */
function apply(items: readonly ItemRecord[], updates: Updates | null): ItemRecord[] {
  if (!updates) return [...items];
  return sortItems(items.map((entry) => ({ ...entry, ...(updates[entry.id] ?? {}) })));
}
const shape = (items: readonly ItemRecord[]) => items.map((entry) => `${'-'.repeat(entry.depth)}${entry.id}`).join(' ');

describe('outline', () => {
  const outline = () => [item('a', 0), item('b', 1), item('c', 2), item('d', 1), item('e', 0), item('f', 0)];

  it('reads pending creates and odd values', () => {
    const pending = toItem({ id: '#n1', kind: 'bullet', depth: 9, done: true, dueAt: '2026-01-01' }, 'L');
    expect(pending).toMatchObject({ id: 'n1', listId: 'L', kind: 'bullet', depth: 5, done: false, dueAt: null });
  });

  it('finds branches and visible rows', () => {
    const items = outline();
    expect(branchEnd(items, 0)).toBe(4);
    expect(branchEnd(items, 1)).toBe(3);
    const collapsed = items.map((entry) => (entry.id === 'a' ? { ...entry, collapsed: true } : entry));
    expect(visibleRows(collapsed, false).map((row) => row.item.id)).toEqual(['a', 'e', 'f']);
    const done = items.map((entry) => (entry.id === 'b' || entry.id === 'f' ? { ...entry, done: true } : entry));
    expect(visibleRows(done, true).map((row) => row.item.id)).toEqual(['a', 'd', 'e']);
    expect(visibleRows(items, false).find((row) => row.item.id === 'a')?.parent).toBe(true);
  });

  it('indents and outdents whole branches', () => {
    const items = outline();
    expect(indent(items, 0)).toBeNull();
    expect(shape(apply(items, indent(items, 3)))).toBe('a -b --c --d e f');
    expect(shape(apply(items, indent(items, 4)))).toBe('a -b --c -d -e f');
    expect(shape(apply(items, outdent(items, 1)))).toBe('a b -c -d e f');
    expect(outdent(items, 0)).toBeNull();
    const deep = [item('x', 0), item('y', 1), item('z', 5)];
    expect(indent(deep, 1)).toBeNull();
  });

  it('moves branches among their siblings', () => {
    const items = outline();
    expect(shape(apply(items, moveUp(items, 4)))).toBe('e a -b --c -d f');
    expect(shape(apply(items, moveDown(items, 0)))).toBe('e a -b --c -d f');
    expect(shape(apply(items, moveDown(items, 1)))).toBe('a -d -b --c e f');
    expect(moveUp(items, 1)).toBeNull();
    expect(moveDown(items, 5)).toBeNull();
    expect(moveDown(items, 3)).toBeNull();
  });

  it('drops a branch anywhere, at a depth that fits', () => {
    const items = outline();
    expect(shape(apply(items, moveTo(items, 4, -1, 0)))).toBe('e a -b --c -d f');
    expect(shape(apply(items, moveTo(items, 1, 5, 3)))).toBe('a -d e f -b --c');
    expect(shape(apply(items, moveTo(items, 5, 0, 0)))).toBe('a f -b --c -d e');
    expect(moveTo(items, 0, 2, 0)).toBeNull();
    expect(moveTo(items, 4, 3, 0)).toBeNull();
    expect(shape(apply(items, moveTo(items, 4, 3, 2)))).toBe('a -b --c -d --e f');
  });

  it('places new items and orphans', () => {
    const items = outline();
    const child = slotAfter(items, 0);
    expect(child.depth).toBe(1);
    expect(child.order > items[0]!.order && child.order < items[1]!.order).toBe(true);
    const sibling = slotAfter(items, 3);
    expect(sibling.depth).toBe(1);
    expect(sibling.order > items[3]!.order && sibling.order < items[4]!.order).toBe(true);
    const folded = items.map((entry) => (entry.id === 'a' ? { ...entry, collapsed: true } : entry));
    const after = slotAfter(folded, 0);
    expect(after.depth).toBe(0);
    expect(after.order > items[3]!.order && after.order < items[4]!.order).toBe(true);
    expect(orphans(items, 0)).toEqual({ b: { depth: 0 }, c: { depth: 1 }, d: { depth: 0 } });
  });

  it('groups lists for the rail', () => {
    const base = { title: '', notes: '', organizer: 'ana', participants: [], tags: [] };
    const lists = [{ ...base, id: '1', groupId: 'g' }, { ...base, id: '2', groupId: null }, { ...base, id: '3', groupId: 'gone' }];
    const groups = [{ id: 'g', name: 'Home', owner: 'ana', mine: true, sortOrder: 0, position: 0, participants: [] }];
    const sections = groupLists(lists as never, groups);
    expect(sections.map((section) => [section.group?.id ?? null, section.lists.map((list) => list.id)])).toEqual([
      ['g', ['1']],
      [null, ['2', '3']],
    ]);
  });
});

describe('find, paste and export', () => {
  it('keeps parents of matches', async () => {
    const { filteredRows } = await import('./model');
    const items = [item('top', 0), item('mid', 1), item('milk', 2, { labels: ['shop'] }), item('other', 0)];
    expect(filteredRows(items, 'MILK', null).map((row) => row.item.id)).toEqual(['top', 'mid', 'milk']);
    expect(filteredRows(items, '', 'shop').map((row) => row.item.id)).toEqual(['top', 'mid', 'milk']);
    expect(filteredRows(items, 'other', 'shop')).toEqual([]);
  });

  it('reads pasted lines', async () => {
    const { parsePaste } = await import('./model');
    const lines = parsePaste('\n- [x] Milk\n  - [ ] Oat\n\t* Eggs\n3. Bread\nPlain\n\n');
    expect(lines).toEqual([
      { text: 'Milk', depth: 0, kind: 'checkbox', done: true },
      { text: 'Oat', depth: 1, kind: 'checkbox', done: false },
      { text: 'Eggs', depth: 1, kind: 'bullet', done: false },
      { text: 'Bread', depth: 0, kind: 'bullet', done: false },
      { text: 'Plain', depth: 0, kind: null, done: false },
    ]);
  });

  it('exports Markdown', async () => {
    const { toMarkdown } = await import('./model');
    const items = [item('Milk', 0, { kind: 'checkbox', done: true }), item('Oat', 1, { kind: 'bullet' }), item('Note', 0, { kind: 'paragraph' })];
    expect(toMarkdown('Shop', 'Saturday', items)).toBe('# Shop\n\nSaturday\n\n- [x] Milk\n  - Oat\nNote\n');
  });
});
