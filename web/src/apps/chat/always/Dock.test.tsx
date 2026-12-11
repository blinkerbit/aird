// The chat button beside other pages (wide screens, off the chat page).
import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { openPanel, panel } from '@shell';
import { dockId } from '../data/store';
import { Dock, DOCK_KEY } from './Dock';
import { useWide } from './media';
import { dockOpener, unreadTotal } from './runtime';

const where = vi.hoisted(() => ({ path: '/mail', who: null as Me | null, chatTile: false }));

vi.mock('preact-iso/router', () => ({ useLocation: () => ({ path: where.path }) }));
vi.mock('./media', () => ({ useWide: vi.fn(() => true) }));
vi.mock('./runtime', async () => {
  const { signal } = await import('@preact/signals');
  return { dockOpener: signal(null), unreadTotal: signal(0) };
});
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  openPanel: vi.fn(),
  useMe: () => where.who,
  sectionOpen: (id: string) => where.chatTile && id === 'chat',
}));

function person(): Me {
  return { user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: {}, flags: {}, mail: { primary: null, shared: [] }, build: 'test' };
}

describe('Dock', () => {
  beforeEach(() => {
    where.path = '/mail';
    where.who = person();
    where.chatTile = false;
    vi.mocked(useWide).mockReturnValue(true);
    panel.value = null;
  });

  afterEach(() => {
    unreadTotal.value = 0;
    dockId.value = '';
    panel.value = null;
  });

  it('opens the chat panel from other pages, with the unread count', () => {
    unreadTotal.value = 3;
    render(<Dock />);
    const button = screen.getByRole('button', { name: 'Open chat, 3 unread' });
    expect(button.textContent).toContain('3');
    fireEvent.click(button);
    expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ key: 'chat-dock', title: 'Messages' }));
    expect(typeof dockOpener.value).toBe('function');
    dockOpener.value?.('c7');
    expect(dockId.value).toBe('c7');
  });

  it('hides while the side chat is open, and stays available for a different panel', () => {
    panel.value = { key: DOCK_KEY, title: 'Messages', render: () => null };
    const open = render(<Dock />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(typeof dockOpener.value).toBe('function');
    open.unmount();
    panel.value = { key: 'outbox', title: 'Outbox', render: () => null };
    render(<Dock />);
    expect(screen.getByRole('button', { name: 'Open chat' })).toBeTruthy();
  });

  it('hides while a chat tile is open', () => {
    where.chatTile = true;
    render(<Dock />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(dockOpener.value).toBeNull();
  });

  it('stays away on the chat page, on narrow screens and until it knows who is signed in', () => {
    where.path = '/chat';
    const first = render(<Dock />);
    expect(screen.queryByRole('button')).toBeNull();
    first.unmount();
    where.path = '/files';
    vi.mocked(useWide).mockReturnValue(false);
    const second = render(<Dock />);
    expect(screen.queryByRole('button')).toBeNull();
    second.unmount();
    vi.mocked(useWide).mockReturnValue(true);
    where.who = null;
    render(<Dock />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(dockOpener.value).toBeNull();
  });
});
