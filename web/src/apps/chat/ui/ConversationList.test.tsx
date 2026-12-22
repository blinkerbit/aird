// The conversation list: order, previews, badges, filter, menus and states.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallState } from '@lib/legacy/chat/calls';
import type { SecureRoom } from '@lib/legacy/chat/secret';
import { navigate } from '@shell';
import { conv, member } from '../test-fixtures';
import { chatApi } from '../data/api';
import { conversations, listError, listStatus, me } from '../data/store';
import { ConversationList } from './ConversationList';
import { openNewChat } from './dialogs/host';
import { secureRooms } from './secure-state';

vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), navigate: vi.fn() }));
vi.mock('@lib/legacy/chat/e2e', () => ({
  e2eSupported: () => false,
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  initE2E: vi.fn(),
  decryptText: vi.fn(),
  ensureConversationKey: vi.fn(),
  requestKeyShare: vi.fn(),
}));
vi.mock('../data/api', () => ({
  chatApi: {
    conversations: vi.fn(() => Promise.resolve({ conversations: [] })),
    answerRequest: vi.fn(() => Promise.resolve({ ok: true })),
    mute: vi.fn(() => Promise.resolve({ muted: true })),
    messages: vi.fn(() => Promise.resolve({ messages: [] })),
  },
}));
vi.mock('./dialogs/host', () => ({
  openChatSearch: vi.fn(() => Promise.resolve(null)),
  openConversationSettings: vi.fn(),
  openKeyBackup: vi.fn(),
  openNewChat: vi.fn(() => Promise.resolve('new1')),
  openNewGroup: vi.fn(() => Promise.resolve(null)),
}));

const IDLE: CallState = { phase: 'idle', mode: 'audio', callId: '', conversationId: '', incoming: null, minimized: false, status: '', ending: false };

function rowNames(): string[] {
  return [...document.querySelectorAll('.chat-row-name')].map((el) => el.textContent ?? '');
}

describe('ConversationList', () => {
  beforeEach(() => {
    // happy-dom has no layout: give the scroller and rows real sizes.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(68);
    me.value = 'ana';
    listStatus.value = 'ready';
    conversations.value = [
      conv('c1', { peer_username: 'ben', peer_display_name: 'Ben', last_preview: 'see you', unread: 2 }),
      conv('c2', { kind: 'group', title: 'Team', members: [member('ana'), member('ben'), member('cleo')], muted: true, last_type: 'gif' }),
      conv('c3', { peer_username: 'cleo', peer_display_name: 'Cleo', request: 'incoming', members: [member('ana', 0), member('cleo')] }),
    ];
  });

  afterEach(() => {
    secureRooms.value = [];
    conversations.value = [];
  });

  it('puts requests first and shows previews, unread counts and mute', () => {
    render(<ConversationList activeId="" secureId="" call={{ ...IDLE, phase: 'live', conversationId: 'c1' }} />);
    expect(rowNames()).toEqual(['Cleo', 'Ben', 'Team']);
    expect(screen.getByText('Wants to chat with you')).toBeTruthy();
    expect(screen.getByText('see you')).toBeTruthy();
    expect(screen.getByText('GIF')).toBeTruthy();
    expect(screen.getByLabelText('2 unread')).toBeTruthy();
    expect(screen.getByLabelText('Muted')).toBeTruthy();
    expect(screen.getByText('In call')).toBeTruthy();
  });

  it("shows a reference in a preview by its item's title, not its random name", async () => {
    const { setupFakeRefs } = await import('@kit/ref/testing');
    const refs = setupFakeRefs({ items: [{ kind: 'list', name: '58a8jk-f089', state: 'ok', canOpen: true, title: 'Q1 plan' }] });
    try {
      conversations.value = [conv('c1', { peer_username: 'ben', peer_display_name: 'Ben', last_preview: 'See the plan $$58a8jk-f089 before Friday' })];
      render(<ConversationList activeId="" secureId="" call={IDLE} />);
      const preview = document.querySelector('.chat-row-preview')!;
      await waitFor(() => expect(preview.textContent).toBe('See the plan Q1 plan before Friday'));
      expect(preview.textContent).not.toContain('58a8jk');
    } finally {
      refs.cleanup();
    }
  });

  it('has no old chat key button once end-to-end encryption is on here', async () => {
    const { keysState } = await import('../e2ee/state');
    const shell = await import('@shell');
    const { unmount } = render(<ConversationList activeId="" secureId="" call={IDLE} />);
    expect(screen.getByRole('button', { name: 'Chat key backup' })).toBeTruthy();
    unmount();
    vi.spyOn(shell, 'useMe').mockReturnValue({ user: { username: 'ana' }, flags: { e2ee: true }, plugins: {} } as never);
    keysState.value = 'on';
    try {
      render(<ConversationList activeId="" secureId="" call={IDLE} />);
      expect(screen.queryByRole('button', { name: 'Chat key backup' })).toBeNull();
    } finally {
      keysState.value = 'disabled';
      vi.mocked(shell.useMe).mockRestore();
    }
  });

  it('filters by name or member, and says when nothing matches', () => {
    render(<ConversationList activeId="" secureId="" call={IDLE} />);
    const filter = screen.getByRole('searchbox', { name: 'Filter conversations' });
    fireEvent.input(filter, { target: { value: 'cleo' } });
    expect(rowNames()).toEqual(['Cleo', 'Team']);
    fireEvent.input(filter, { target: { value: 'zed' } });
    expect(screen.getByText('No matching conversations')).toBeTruthy();
  });

  it('opens a conversation in the chat screen, or where the dock says', () => {
    const { unmount } = render(<ConversationList activeId="" secureId="" call={IDLE} />);
    fireEvent.click(screen.getByText('Ben'));
    expect(navigate).toHaveBeenCalledWith('/chat?c=c1');
    unmount();
    const onOpen = vi.fn();
    render(<ConversationList activeId="" secureId="" call={IDLE} onOpenConversation={onOpen} />);
    fireEvent.click(screen.getByText('Team'));
    expect(onOpen).toHaveBeenCalledWith('c2');
  });

  it('accepts a request from the row menu', async () => {
    vi.mocked(chatApi.conversations).mockResolvedValue({ conversations: [conv('c3', { peer_username: 'cleo', peer_display_name: 'Cleo', last_preview: 'welcome' })] });
    render(<ConversationList activeId="" secureId="" call={IDLE} />);
    fireEvent.contextMenu(screen.getByText('Cleo'));
    const menu = await screen.findByRole('menu', { name: 'Conversation actions' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Accept' }));
    await waitFor(() => expect(chatApi.answerRequest).toHaveBeenCalledWith('c3', 'accept'));
    await waitFor(() => expect(screen.getByText('welcome')).toBeTruthy());
    expect(screen.queryByText('Wants to chat with you')).toBeNull();
  });

  it('starts a new chat and opens it', async () => {
    render(<ConversationList activeId="" secureId="" call={IDLE} />);
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    await waitFor(() => expect(openNewChat).toHaveBeenCalled());
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/chat?c=new1'));
  });

  it('lists Secure Chat rooms on top', () => {
    const room: SecureRoom = { roomId: 'r1', peer: 'dan', open: false, requested: true, unread: 0, rtcLink: false, messages: [] };
    secureRooms.value = [room];
    render(<ConversationList activeId="" secureId="" call={IDLE} />);
    expect(rowNames()[0]).toBe('dan');
    expect(screen.getByText('Wants an Enhanced Secure Chat')).toBeTruthy();
  });

  it('shows placeholders while loading and a retry when loading failed', () => {
    conversations.value = [];
    listStatus.value = 'loading';
    const { container, unmount } = render(<ConversationList activeId="" secureId="" call={IDLE} />);
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
    unmount();
    listStatus.value = 'error';
    listError.value = 'Network down';
    render(<ConversationList activeId="" secureId="" call={IDLE} />);
    expect(screen.getByText("Couldn't load your conversations")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(chatApi.conversations).toHaveBeenCalled();
  });
});
