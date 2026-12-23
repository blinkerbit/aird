// A narrow Planner (a narrow workspace tile): beside the pane, the rail would
// squeeze an open list to a letter a line, so planner.css folds it away behind
// a button above the pane (a container query on the Planner's own width) and
// slides it over the pane when that is pressed. Here: the button and its
// state, the focus moving into the rail and back, and the rail folding away
// again on Escape, on the shade and when something is opened. jsdom doesn't
// run container queries; the CSS is checked on staging.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import type { ComponentChildren } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BreakpointScope, type Breakpoint } from '@kit/layout';
import type * as ShellApi from '@shell';

vi.mock('@shell', async (importOriginal) => {
  const real = await importOriginal<typeof ShellApi>();
  const { useState } = await import('preact/hooks');
  return {
    ...real,
    navigate: () => undefined,
    useTile: () => null,
    useSetting: <T,>(): [T | undefined, (value: T) => void] => {
      const [value, setValue] = useState<T | undefined>(undefined);
      return [value, setValue];
    },
    useMe: () => ({ user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: { lists: true }, flags: { planner: true }, build: 'test' }),
  };
});

vi.mock('./lists-bridge', async () => {
  const { h } = await import('preact');
  return {
    ListsRail: () => h('nav', { 'aria-label': 'Your lists' }, h('a', { href: '/planner?list=L1' }, 'Groceries')),
    ListView: ({ id }: { id: string }) => h('p', null, `List ${id}`),
    ListDialog: () => null,
    GroupDialog: () => null,
    registerListsIcons: () => undefined,
    useIndex: () => ({ lists: [], groups: [] }),
  };
});

vi.mock('./polls-bridge', async () => {
  const { h } = await import('preact');
  return {
    usePolls: () => ({ polls: [], pending: [], status: 'ready', stale: false, refresh: () => undefined }),
    PollsRail: () => h('nav', { 'aria-label': 'Polls' }),
    PollView: ({ id }: { id: string }) => h('p', null, `Poll ${id}`),
    PollDialog: () => null,
  };
});

vi.mock('./ui/MyTasks', async () => {
  const { h } = await import('preact');
  return { MyTasks: () => h('section', { 'aria-label': 'My tasks' }) };
});

const { default: PlannerScreen } = await import('./PlannerScreen');

function sized(size: Breakpoint, children: ComponentChildren) {
  return <BreakpointScope.Provider value={size}>{children}</BreakpointScope.Provider>;
}

const railButton = () => screen.getByRole('button', { name: 'Tasks, lists and polls' });

describe('a narrow Planner', () => {
  afterEach(() => cleanup());

  it('slides the rail out from a button above the pane, and folds it away on Escape', async () => {
    const view = render(sized('tablet', <PlannerScreen params={{}} query={{ list: 'L1' }} />));
    const button = railButton();
    const screenEl = view.container.querySelector('.planner-screen');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    const rail = document.getElementById(button.getAttribute('aria-controls') ?? '');
    expect(rail?.classList.contains('planner-rail')).toBe(true);
    expect(screenEl?.hasAttribute('data-rail-open')).toBe(false);

    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(screenEl?.hasAttribute('data-rail-open')).toBe(true);
    // The focus goes into the rail, to its first link.
    await waitFor(() => expect(document.activeElement?.textContent).toBe('My tasks'));

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(screenEl?.hasAttribute('data-rail-open')).toBe(false);
    expect(document.activeElement).toBe(button);
  });

  it('folds the rail away when the shade is pressed or something is opened', () => {
    const view = render(sized('tablet', <PlannerScreen params={{}} query={{ list: 'L1' }} />));
    const shade = view.container.querySelector<HTMLElement>('.planner-rail-shade');
    fireEvent.click(railButton());
    expect(railButton().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(shade ?? document.body);
    expect(railButton().getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(railButton());
    view.rerender(sized('tablet', <PlannerScreen params={{}} query={{ list: 'L2' }} />));
    expect(screen.getByText('List L2')).toBeTruthy();
    expect(railButton().getAttribute('aria-expanded')).toBe('false');
  });

  it('has no rail button on a phone, where the rail and the pane take turns', () => {
    render(sized('phone', <PlannerScreen params={{}} query={{ list: 'L1' }} />));
    expect(screen.queryByRole('button', { name: 'Planner' })).toBeNull();
    expect(screen.getByText('List L1')).toBeTruthy();
  });
});
