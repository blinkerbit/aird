// The host and the people dialogs: new chat and new group, opened through
// their openers (so each dialog's code loads the way it does on a page).
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineError } from '@engine';
import { DialogHost } from '@kit/dialog';
import { Toaster, toasts } from '@kit/toast';
import { chatApi } from '../../data/api';
import { conversations, me } from '../../data/store';
import type { Conversation, Member } from '../../data/types';
import { ChatDialogHost, closeChatDialogs, openNewChat, openNewGroup } from './host';

vi.mock('../../data/api', () => ({
  chatApi: {
    conversations: vi.fn(),
    searchUsers: vi.fn(),
    startDirect: vi.fn(),
    startGroup: vi.fn(),
  },
  avatarUrl: (username: string) => `/api/avatar/${username}`,
}));

vi.mock('@lib/legacy/chat/e2e', () => ({
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  e2eSupported: () => false,
  initE2E: vi.fn(),
  decryptText: vi.fn(),
  ensureConversationKey: vi.fn(),
  requestKeyShare: vi.fn(),
}));

const USERS = [
  { username: 'ana', display_name: 'Ana Lima' },
  { username: 'ben', display_name: 'Ben Brooks' },
  { username: 'cleo', display_name: 'Cleo Park' },
];

function member(username: string, accepted = 1): Member {
  return { username, display_name: username, accepted };
}

function conv(id: string, kind: 'dm' | 'group', names: readonly string[], title = ''): Conversation {
  const peer = kind === 'dm' ? (names[0] ?? '') : '';
  return {
    id,
    kind,
    title,
    peer_username: peer,
    peer_display_name: peer,
    members: ['ana', ...names].map((name) => member(name)),
    request: null,
    muted: false,
    updated_at: '2026-12-01T10:00:00Z',
    unread: 0,
    last_preview: '',
    last_type: null,
    last_e2e: null,
    avatar_url: '',
  };
}

function renderHost(): void {
  render(
    <>
      <ChatDialogHost />
      <DialogHost />
      <Toaster />
    </>,
  );
}

beforeEach(() => {
  me.value = 'ana';
  conversations.value = [];
  vi.mocked(chatApi.conversations).mockImplementation(() => Promise.resolve({ conversations: [...conversations.value] }));
  vi.mocked(chatApi.searchUsers).mockImplementation((q: string) =>
    Promise.resolve({ users: USERS.filter((user) => `${user.username} ${user.display_name}`.toLowerCase().includes(q.toLowerCase())) }),
  );
  renderHost();
});

afterEach(() => {
  closeChatDialogs();
  toasts.value = [];
});

describe('new chat', () => {
  it('finds a person (never me) and opens a chat with them', async () => {
    vi.mocked(chatApi.startDirect).mockResolvedValue({ conversation: conv('c-ben', 'dm', ['ben']) });
    let result: string | null | undefined;
    act(() => {
      void openNewChat().then((id) => (result = id));
    });
    await screen.findByRole('heading', { name: 'New chat' });
    const input = screen.getByRole('combobox', { name: 'Find people' });
    fireEvent.input(input, { target: { value: 'a' } });
    // One letter isn't enough for the server.
    expect(chatApi.searchUsers).not.toHaveBeenCalled();
    fireEvent.input(input, { target: { value: 'li' } });
    await waitFor(() => expect(chatApi.searchUsers).toHaveBeenCalled());
    expect(screen.queryByRole('option', { name: /Ana Lima/ })).toBeNull();

    fireEvent.input(input, { target: { value: 'be' } });
    fireEvent.click(await screen.findByRole('option', { name: /Ben Brooks/ }));
    await waitFor(() => expect(result).toBe('c-ben'));
    expect(chatApi.startDirect).toHaveBeenCalledWith('ben');
    expect(conversations.value.map((c) => c.id)).toEqual(['c-ben']);
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'New chat' })).toBeNull());
  });

  it("shows the server's refusal, stays open, and resolves null when cancelled", async () => {
    vi.mocked(chatApi.startDirect).mockRejectedValue(new EngineError({ code: 'not_found', status: 404, message: 'User not found' }));
    let result: string | null | undefined;
    act(() => {
      void openNewChat().then((id) => (result = id));
    });
    const input = await screen.findByRole('combobox', { name: 'Find people' });
    fireEvent.input(input, { target: { value: 'be' } });
    fireEvent.click(await screen.findByRole('option', { name: /Ben Brooks/ }));
    expect(await screen.findByText('User not found')).toBeTruthy();
    expect(result).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(result).toBeNull());
  });

  it('says plainly when the connection is down', async () => {
    vi.mocked(chatApi.startDirect).mockRejectedValue(new EngineError({ code: 'offline', message: 'Failed to fetch' }));
    act(() => {
      void openNewChat();
    });
    const input = await screen.findByRole('combobox', { name: 'Find people' });
    fireEvent.input(input, { target: { value: 'be' } });
    fireEvent.click(await screen.findByRole('option', { name: /Ben Brooks/ }));
    expect(await screen.findByText("You're offline. Try again when you're connected.")).toBeTruthy();
  });
});

function acceptedDm(peer: string, display: string): Conversation {
  return { ...conv(`dm-${peer}`, 'dm', [peer]), peer_display_name: display };
}

describe('new group', () => {
  it('creates a group with its name and the people picked', async () => {
    conversations.value = [acceptedDm('ben', 'Ben Brooks'), acceptedDm('cleo', 'Cleo Park')];
    vi.mocked(chatApi.startGroup).mockResolvedValue({ conversation: conv('g-new', 'group', ['ben', 'cleo'], 'Q4 plans') });
    let result: string | null | undefined;
    act(() => {
      void openNewGroup().then((id) => (result = id));
    });
    fireEvent.input(await screen.findByLabelText('Group name'), { target: { value: '  Q4 plans ' } });
    const people = screen.getByRole('combobox', { name: 'People' });
    const searches = vi.mocked(chatApi.searchUsers).mock.calls.length;
    fireEvent.input(people, { target: { value: 'be' } });
    fireEvent.click(await screen.findByRole('option', { name: /Ben Brooks/ }));
    fireEvent.input(people, { target: { value: 'cl' } });
    fireEvent.click(await screen.findByRole('option', { name: /Cleo Park/ }));
    expect(vi.mocked(chatApi.searchUsers).mock.calls).toHaveLength(searches);
    expect(screen.getByRole('button', { name: 'Remove Ben Brooks' })).toBeTruthy();
    expect(screen.getByText('2 of 31 people added')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(result).toBe('g-new'));
    expect(chatApi.startGroup).toHaveBeenCalledWith('Q4 plans', ['ben', 'cleo']);
  });

  it('asks for at least one person before creating', async () => {
    act(() => {
      void openNewGroup();
    });
    await screen.findByRole('heading', { name: 'New group' });
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
    expect(await screen.findByText('Add at least one person.')).toBeTruthy();
    expect(chatApi.startGroup).not.toHaveBeenCalled();
  });

  it("shows the server's limit when it refuses", async () => {
    conversations.value = [acceptedDm('ben', 'Ben Brooks')];
    vi.mocked(chatApi.startGroup).mockRejectedValue(new EngineError({ code: 'bad_request', status: 400, message: 'Group cannot exceed 32 members' }));
    act(() => {
      void openNewGroup();
    });
    const people = await screen.findByRole('combobox', { name: 'People' });
    fireEvent.input(people, { target: { value: 'be' } });
    fireEvent.click(await screen.findByRole('option', { name: /Ben Brooks/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
    expect(await screen.findByText('Group cannot exceed 32 members')).toBeTruthy();
  });
});
