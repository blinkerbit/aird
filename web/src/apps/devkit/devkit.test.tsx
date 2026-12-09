import { render, screen } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import manifest from './manifest';

describe('devkit section', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(56);
  });

  it('is served on staging only, at /dev/kit', () => {
    expect(manifest.staging).toBe(true);
    expect(manifest.nav).toBeUndefined();
    expect(manifest.routes.map((route) => route.path)).toEqual(['/dev/kit']);
  });

  it('renders every block', async () => {
    const { default: Screen } = await manifest.routes[0]!.load();
    render(<Screen params={{}} query={{}} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Kit gallery' })).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual([
      'Buttons',
      'Feedback',
      'Menus, dialogs, tooltips',
      'Inputs',
      'Lists and trees',
      'People and tags',
      'Search and layout',
    ]);
    expect(screen.getByRole('listbox', { name: '10,000 rows' })).toBeTruthy();
  });
});
