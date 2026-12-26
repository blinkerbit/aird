import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStored, removeStored } from '@lib/storage';
import { BreakpointScope, Panes, PanesScope, type Breakpoint } from './index';
import { reloadPaneWidths, widthsFor } from './widths';

function rect(width: number): DOMRect {
  return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 600, width, height: 600, toJSON: () => ({}) };
}

/** The panes are 1000 px wide; the list and the aside are what the grid gives them. */
function sizes(list = 320, aside = 240): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('kit-panes-list')) return rect(list);
    if (this.classList.contains('kit-panes-aside')) return rect(aside);
    return rect(1000);
  });
}

function show(section: string, size: Breakpoint, withAside = false, detail: string | null = null) {
  return render(
    <PanesScope.Provider value={section}>
      <BreakpointScope.Provider value={size}>
        <Panes aside={withAside ? <p>Aside</p> : undefined} list={<p>List</p>} detail={detail ? <p>{detail}</p> : null} empty={<p>Nothing open</p>} />
      </BreakpointScope.Provider>
    </PanesScope.Provider>,
  );
}

beforeEach(() => {
  removeStored('shell.panes');
  reloadPaneWidths();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pane gutters', () => {
  it('remembers a dragged list width for that section only, within limits, and a double-click puts the usual width back', () => {
    sizes();
    const view = show('chat', 'tablet');
    const panes = view.container.querySelector<HTMLElement>('.kit-panes');
    const usual = panes?.style.gridTemplateColumns;
    const bar = screen.getByRole('separator', { name: 'Resize the list' });
    fireEvent.pointerDown(bar, { clientX: 320, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 420, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 420, pointerId: 1 });
    expect(widthsFor('chat').list).toBe(420);
    expect(widthsFor('mail').list).toBeUndefined();
    expect(readStored<Record<string, { list?: number }>>('shell.panes')?.['chat']?.list).toBe(420);
    expect(bar.getAttribute('aria-valuenow')).toBe('420');

    // Never more than 60 % of the panes, never less than 16rem.
    fireEvent.pointerDown(bar, { clientX: 320, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 2000, pointerId: 1 });
    expect(widthsFor('chat').list).toBe(600);
    fireEvent.pointerDown(bar, { clientX: 320, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 0, pointerId: 1 });
    expect(widthsFor('chat').list).toBe(256);

    fireEvent.doubleClick(bar);
    expect(widthsFor('chat').list).toBeUndefined();
    expect(panes?.style.gridTemplateColumns).toBe(usual);
  });

  it('moves by keyboard: arrows nudge, Enter puts the usual width back', () => {
    sizes();
    show('lists', 'tablet');
    const bar = screen.getByRole('separator', { name: 'Resize the list' });
    expect(bar.tabIndex).toBe(0);
    fireEvent.keyDown(bar, { key: 'ArrowRight' });
    expect(widthsFor('lists').list).toBe(336);
    fireEvent.keyDown(bar, { key: 'Enter' });
    expect(widthsFor('lists').list).toBeUndefined();
  });

  it('lays out by the tile’s own width: one pane with Back when narrow, three with the aside when wide', () => {
    sizes();
    const narrow = show('mail', 'phone', true, 'Message');
    expect(screen.queryByRole('separator')).toBeNull();
    expect(narrow.container.querySelector('.kit-panes')?.getAttribute('data-layout')).toBe('phone');
    expect(narrow.container.querySelector('.kit-panes-list')?.getAttribute('aria-hidden')).toBe('true');
    expect(narrow.container.querySelector('.kit-panes-aside')).toBeNull();
    expect(narrow.container.querySelector('.kit-panes-detail')?.hasAttribute('tabindex')).toBe(false);
    narrow.unmount();

    const wide = show('mail', 'desktop', true);
    expect(wide.container.querySelector('.kit-panes-aside')).toBeTruthy();
    expect(screen.getAllByRole('separator')).toHaveLength(2);
    const aside = screen.getByRole('separator', { name: 'Resize the side column' });
    fireEvent.pointerDown(aside, { clientX: 240, pointerId: 1 });
    fireEvent.pointerUp(aside, { clientX: 1000, pointerId: 1 });
    // At most a quarter of the panes (and 24rem).
    expect(widthsFor('mail').aside).toBe(250);
  });
});
