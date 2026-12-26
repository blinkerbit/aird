// The Files toolbar on a phone: the name filter's placeholder is short enough
// to read in the narrow box (at 360px and 390px), and the desktop keeps its
// full wording.
import { render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { Toolbar, type ToolbarProps } from './Toolbar';

const base: ToolbarProps = {
  phone: false,
  name: '',
  onName: () => {},
  filter: { categories: [], extensions: [] },
  onFilter: () => {},
  order: { key: 'name', descending: false },
  onSort: () => {},
  view: 'list',
  onView: () => {},
  showHidden: false,
  onShowHidden: () => {},
  inFolder: true,
  extra: [],
};

describe('files toolbar name filter placeholder', () => {
  it('uses the short placeholder on a phone', () => {
    render(<Toolbar {...base} phone />);
    expect(screen.getByRole('searchbox', { name: 'Filter by name' }).getAttribute('placeholder')).toBe('Filter');
  });

  it('keeps the full placeholder on a desktop', () => {
    render(<Toolbar {...base} />);
    expect(screen.getByRole('searchbox', { name: 'Filter by name' }).getAttribute('placeholder')).toBe('Filter this folder');
  });
});
