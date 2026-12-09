import { act, fireEvent, render, screen } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { createSelection, VirtualList } from '@kit/list';
import { Picker } from '@kit/picker';
import { Tree, type TreeNode } from '@kit/tree';

describe('selection', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];

  it('follows Gmail-like click rules', () => {
    const selection = createSelection('multi');
    selection.click('b', {}, order);
    expect([...selection.selected.value]).toEqual(['b']);
    selection.click('d', { shiftKey: true }, order);
    expect([...selection.selected.value]).toEqual(['b', 'c', 'd']);
    selection.click('a', { ctrlKey: true }, order);
    expect(selection.count.value).toBe(4);
    selection.click('c', { metaKey: true }, order);
    expect(selection.isSelected('c')).toBe(false);
    expect(selection.active.value).toBe('c');
  });

  it('extends a range backwards from the anchor', () => {
    const selection = createSelection('multi');
    selection.only('d');
    selection.extendTo('b', order);
    expect([...selection.selected.value]).toEqual(['b', 'c', 'd']);
  });

  it('starts a Shift range at the row the arrow keys reached', () => {
    const selection = createSelection('multi');
    selection.setActive('a');
    selection.setActive('b');
    selection.extendTo('c', order);
    selection.extendTo('d', order);
    expect([...selection.selected.value]).toEqual(['b', 'c', 'd']);
    selection.extendTo('c', order);
    expect([...selection.selected.value]).toEqual(['b', 'c']);
  });

  it('adds a Shift range to rows picked before it', () => {
    const selection = createSelection('multi');
    selection.click('a', {}, order);
    selection.click('c', { ctrlKey: true }, order);
    selection.click('e', { shiftKey: true }, order);
    expect(new Set(selection.selected.value)).toEqual(new Set(['a', 'c', 'd', 'e']));
  });

  it('keeps single mode to one row', () => {
    const selection = createSelection('single');
    selection.click('a', {}, order);
    selection.click('c', { ctrlKey: true }, order);
    selection.selectAll(order);
    expect([...selection.selected.value]).toEqual(['c']);
  });

  it('drops rows that went away', () => {
    const selection = createSelection('multi');
    selection.selectAll(order);
    selection.setActive('e');
    selection.retain(['a', 'b']);
    expect([...selection.selected.value]).toEqual(['a', 'b']);
    expect(selection.active.value).toBeNull();
  });
});

describe('VirtualList', () => {
  const rows = Array.from({ length: 1000 }, (_, index) => ({ id: `m${index}`, title: `Message ${index}` }));

  // happy-dom has no layout: give the scroller and rows real sizes.
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40);
  });

  function List({ onOpen = () => undefined, onEnd }: { onOpen?: (row: (typeof rows)[number]) => void; onEnd?: () => void }) {
    const [selection] = useState(() => createSelection('multi'));
    return (
      <VirtualList
        items={rows}
        getKey={(row) => row.id}
        estimateSize={40}
        label="Inbox"
        selection={selection}
        onOpen={onOpen}
        onEndReached={onEnd}
        render={(row, state) => <span data-active={state.active ? '' : undefined}>{row.title}</span>}
      />
    );
  }

  it('renders only the rows on screen', () => {
    render(<List />);
    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(5);
    expect(options.length).toBeLessThan(40);
    expect(options[0]?.getAttribute('aria-setsize')).toBe('1000');
  });

  it('moves the cursor with the keyboard and opens with Enter', () => {
    const onOpen = vi.fn();
    render(<List onOpen={onOpen} />);
    const list = screen.getByRole('listbox', { name: 'Inbox' });
    act(() => list.focus()); // focus puts the cursor on the first row
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(list.getAttribute('aria-activedescendant')).toMatch(/-2$/);
    fireEvent.keyDown(list, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledWith(rows[2]);
    fireEvent.keyDown(list, { key: 'End' });
    expect(list.getAttribute('aria-activedescendant')).toMatch(/-999$/);
  });

  it('selects with Space, Shift+Arrow and Ctrl+A, and clears with Escape', () => {
    render(<List />);
    const list = screen.getByRole('listbox', { name: 'Inbox' });
    act(() => list.focus());
    fireEvent.keyDown(list, { key: ' ' });
    fireEvent.keyDown(list, { key: 'ArrowDown', shiftKey: true });
    expect(screen.getAllByRole('option', { selected: true })).toHaveLength(2);
    fireEvent.keyDown(list, { key: 'a', ctrlKey: true });
    expect(screen.getAllByRole('option', { selected: true })).toHaveLength(screen.getAllByRole('option').length);
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(screen.queryAllByRole('option', { selected: true })).toHaveLength(0);
  });

  it('selects from the cursor with Shift+Arrow after moving with plain arrows', () => {
    render(<List />);
    const list = screen.getByRole('listbox', { name: 'Inbox' });
    act(() => list.focus());
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(list, { key: 'ArrowDown', shiftKey: true });
    const picked = screen.getAllByRole('option', { selected: true }).map((row) => row.textContent);
    expect(picked).toEqual(['Message 1', 'Message 2', 'Message 3']);
  });
});

describe('Tree', () => {
  const nodes: TreeNode[] = [
    { id: 'inbox', label: 'Inbox' },
    {
      id: 'projects',
      label: 'Projects',
      children: [
        { id: 'alpha', label: 'Alpha' },
        { id: 'beta', label: 'Beta' },
      ],
    },
    { id: 'sent', label: 'Sent' },
  ];

  function Harness({ onSelect = () => undefined }: { onSelect?: (id: string) => void }) {
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
    return <Tree nodes={nodes} label="Folders" expanded={expanded} onExpandedChange={setExpanded} selected="inbox" onSelect={onSelect} />;
  }

  it('opens, enters and leaves branches with the arrow keys', () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    const projects = screen.getByRole('treeitem', { name: /Projects/ });
    projects.focus();
    fireEvent.keyDown(projects, { key: 'ArrowRight' });
    expect(projects.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(projects, { key: 'ArrowRight' });
    const alpha = screen.getByRole('treeitem', { name: /Alpha/ });
    expect(document.activeElement).toBe(alpha);
    expect(alpha.getAttribute('aria-level')).toBe('2');
    fireEvent.keyDown(alpha, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(projects);
    fireEvent.keyDown(projects, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('projects');
  });
});

describe('Picker', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const people: SearchProvider = {
    id: 'people',
    section: 'core',
    label: 'core.picker.people',
    search: (_query, text) =>
      Promise.resolve(
        [
          { ref: { kind: 'person', id: 'ana' }, title: 'Ana Lima', subtitle: 'ana@staging.test', icon: 'user' },
          { ref: { kind: 'person', id: 'ben' }, title: 'Ben Ray', subtitle: 'ben@staging.test', icon: 'user' },
        ].filter((hit) => hit.title.toLowerCase().includes(text.toLowerCase())) as SearchHit[],
      ),
  };

  function Harness({ onChange }: { onChange: (value: readonly SearchHit[]) => void }) {
    const [value, setValue] = useState<readonly SearchHit[]>([]);
    return (
      <Picker
        label="To"
        providers={[people]}
        multiple
        value={value}
        onChange={(next) => {
          setValue(next);
          onChange(next);
        }}
        freeEntry={(text) => (text.includes('@') ? { ref: { kind: 'person', id: text }, title: text, icon: 'at-sign' } : null)}
      />
    );
  }

  async function type(input: HTMLElement, text: string) {
    fireEvent.input(input, { target: { value: text } });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('searches, picks with Enter and removes with Backspace', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByRole('combobox', { name: 'To' });
    act(() => input.focus());
    await type(input, 'an');
    expect(screen.getByRole('option', { name: /Ana Lima/ })).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ title: 'Ana Lima' })]);
    expect(screen.getByRole('button', { name: 'Remove Ana Lima' })).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('resolves an Enter typed ahead of the results, and keeps every fast entry', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByRole('combobox', { name: 'To' });
    act(() => input.focus());
    await type(input, 'ana');
    // Typed fast: the list still shows the results for "ana" when Enter lands.
    fireEvent.input(input, { target: { value: 'ben' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((input as HTMLInputElement).value).toBe('');
    fireEvent.input(input, { target: { value: 'zoe@example.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => {
      vi.advanceTimersByTime(200);
      for (let tick = 0; tick < 6; tick++) await Promise.resolve();
    });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ title: 'Ben Ray' }), expect.objectContaining({ title: 'zoe@example.com' })]);
  });

  it('gives typed text back when nothing matches it', async () => {
    render(<Harness onChange={() => undefined} />);
    const input = screen.getByRole('combobox', { name: 'To' });
    act(() => input.focus());
    fireEvent.input(input, { target: { value: 'nobody' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => {
      for (let tick = 0; tick < 6; tick++) await Promise.resolve();
    });
    expect((input as HTMLInputElement).value).toBe('nobody');
  });

  it('offers a free entry when nothing matches', async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByRole('combobox', { name: 'To' });
    act(() => input.focus());
    await type(input, 'zoe@example.com');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ title: 'zoe@example.com' })]);
  });
});
