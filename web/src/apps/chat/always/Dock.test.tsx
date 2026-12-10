// The chat button beside other pages (wide screens, chat switched on).
import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { openPanel } from '@shell';
import { dockId } from '../data/store';
import { Dock } from './Dock';
import { useWide } from './media';
import { dockOpener, unreadTotal } from './runtime';

const where = vi.hoisted(() => ({ path: '/mail', who: null as Me | null }));

vi.mock('preact-iso/router', () => ({ useLocation: () => ({ path: where.path }) }));
vi.mock('./media', () => ({ useWide: vi.fn(() => true) }));
vi.mock('./runtime', async () => {
  const { signal } = await import('@preact/signals');
  return { dockOpener: signal(null), unreadTotal: signal(0) };
});
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), openPanel: vi.fn(), useMe: () => where.who }));

function person(chat: 0 | 1): Me {
  return { user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: {}, flags: {}, mail: { primary: null, shared: [] }, uiNext: { chat }, build: 'test' };
}

describe('Dock', () => {
  beforeEach(() => {
    where.path = '/mail';
    where.who = person(1);
    vi.mocked(useWide).mockReturnValue(true);
  });

  afterEach(() => {
    unreadTotal.value = 0;
    dockId.value = '';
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

  it('stays away on the chat page, on narrow screens and while chat is switched off', () => {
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
    where.who = person(0);
    render(<Dock />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(dockOpener.value).toBeNull();
  });
});
