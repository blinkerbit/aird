// Panes on a phone: the list waits under an open item, and the aside is a sheet.
import { render, screen } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { Panes, useBreakpoint } from '@kit/layout';

// A 390px-wide phone. Set before the first breakpoint() call, which is lazy.
vi.stubGlobal('matchMedia', (query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
}));

function Size() {
  return <p>{useBreakpoint()}</p>;
}

describe('Panes on a phone', () => {
  it('shows the list, then the item over it with the list kept', () => {
    const { rerender } = render(
      <>
        <Size />
        <Panes list={<p>the list</p>} detail={null} empty={<p>nothing open</p>} aside={<p>folders</p>} asideLabel="Folders" />
      </>,
    );
    expect(screen.getByText('phone')).toBeTruthy();
    expect(screen.queryByText('nothing open')).toBeNull();
    expect(screen.queryByText('folders')).toBeNull(); // in a closed sheet
    rerender(
      <>
        <Size />
        <Panes list={<p>the list</p>} detail={<p>the item</p>} aside={<p>folders</p>} asideLabel="Folders" />
      </>,
    );
    expect(screen.getByText('the item')).toBeTruthy();
    const list = screen.getByText('the list').parentElement;
    expect(list?.hasAttribute('inert')).toBe(true);
    rerender(
      <>
        <Size />
        <Panes list={<p>the list</p>} detail={null} aside={<p>folders</p>} asideLabel="Folders" asideOpen />
      </>,
    );
    expect(screen.getByRole('dialog', { name: 'Folders' })).toBeTruthy();
  });
});
