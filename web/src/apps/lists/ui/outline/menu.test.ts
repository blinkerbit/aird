// A line's menu: "Copy reference" copies `$$<list>/<line>` for that very line, so it can be pasted
// into a chat; the request carries no words (an end-to-end line's words stay on the device).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenuEntry } from '@kit/menu';
import type { EditorContext } from './edits';
import type { Row } from '../../data/model';

const refs = vi.hoisted(() => ({
  nameFor: vi.fn((_item: { kind: string; id: string; title: string }) => Promise.resolve({ kind: 'line', name: 'bug-fix-dec18-75e2/hello-i-am-the-bugs-bunny-ab12', token: '' })),
  copyReference: vi.fn((_token: { kind: string; name: string }, _title?: string) => Promise.resolve()),
}));
const toasts = vi.hoisted(() => [] as { message: string; tone?: string }[]);
vi.mock('@lib/refs', () => refs);
vi.mock('@kit/toast', () => ({ toast: (entry: { message: string; tone?: string }) => toasts.push(entry) }));
vi.mock('@shell', () => ({ t: (key: string) => key }));

const { lineEntries, copyLineReference } = await import('./menu');

function setup(slug = 'bug-fix-dec18-75e2'): { ctx: EditorContext; row: Row } {
  const item = { id: 'it-1', text: 'stored', depth: 0, kind: 'checkbox', collapsed: false };
  const ctx = {
    list: { id: 'L1', title: 'bug fix', slug, canEdit: true, readOnly: false },
    me: 'ana',
    items: [item],
    shown: [item],
    rows: [],
    structure: false,
    valueOf: () => 'Hello i am the bugs bunny\nsecond line',
    onDetails: vi.fn(),
  } as unknown as EditorContext;
  return { ctx, row: { item, index: 0, parent: null } as unknown as Row };
}

function entry(entries: readonly MenuEntry[], id: string): MenuEntry | undefined {
  return entries.find((one) => 'id' in one && one.id === id);
}

describe('a line’s Copy reference', () => {
  beforeEach(() => {
    refs.nameFor.mockClear();
    refs.copyReference.mockClear();
    toasts.length = 0;
  });

  it('is in the menu, right after Details, when the list has a short name', () => {
    const { ctx, row } = setup();
    const entries = lineEntries(ctx, row);
    expect(entries.map((one) => ('id' in one ? one.id : 'sep')).slice(0, 2)).toEqual(['details', 'mention']);
    expect(entry(entries, 'mention')).toMatchObject({ label: 'lists.copyMention', icon: 'at-sign' });
    const noSlug = setup('');
    expect(entry(lineEntries(noSlug.ctx, noSlug.row), 'mention')).toBeUndefined();
  });

  it('copies $$<list>/<line> with the line’s first line as the title, sending no words', async () => {
    const { ctx, row } = setup();
    await copyLineReference(ctx, row);
    expect(refs.nameFor).toHaveBeenCalledWith({ kind: 'line', id: 'it-1', title: '' });
    expect(refs.copyReference).toHaveBeenCalledWith({ kind: 'line', name: 'bug-fix-dec18-75e2/hello-i-am-the-bugs-bunny-ab12' }, 'Hello i am the bugs bunny');
    expect(toasts).toEqual([{ message: 'lists.copied.lineMention', tone: 'success' }]);
  });

  it('says so when the reference can’t be made', async () => {
    refs.nameFor.mockRejectedValueOnce(new Error('404'));
    const { ctx, row } = setup();
    await copyLineReference(ctx, row);
    expect(refs.copyReference).not.toHaveBeenCalled();
    expect(toasts).toEqual([{ message: 'lists.copied.lineFailed', tone: 'error' }]);
  });
});
