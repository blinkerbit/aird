import { fireEvent, render, screen } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { Toolbar, type View } from './Toolbar';

function show(phone: boolean, view: View = 'list') {
  const onView = vi.fn();
  render(
    <Toolbar phone={phone} name="" onName={vi.fn()} filter={{ categories: [], extensions: [] }} onFilter={vi.fn()} order={{ key: 'name', descending: false }} onSort={vi.fn()} view={view} onView={onView} showHidden={false} onShowHidden={vi.fn()} inFolder={false} extra={[]} />,
  );
  return onView;
}

describe('list or grid', () => {
  it('is a button of its own on a wide screen', () => {
    const onView = show(false);
    fireEvent.click(screen.getByRole('button', { name: 'Grid' }));
    expect(onView).toHaveBeenCalledWith('grid');
  });

  it.each([
    ['list', 'Show as a grid', 'grid'],
    ['grid', 'Show as a list', 'list'],
  ] as const)('sits in the menu on a phone (%s)', async (view, label, next) => {
    const onView = show(true, view);
    expect(screen.queryByRole('button', { name: /^(Grid|List)$/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More folder actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: label }));
    expect(onView).toHaveBeenCalledWith(next);
  });
});
