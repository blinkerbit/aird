// Conversation details: renaming, the group photo, mute, people (add and
// remove), leaving and deleting; each change lands in the chat list.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineError } from '@engine';
import { DialogHost } from '@kit/dialog';
import { Toaster, toasts } from '@kit/toast';
import { navigate } from '@shell';
import { chatApi } from '../../data/api';
import { activeId, conversations, me, presence } from '../../data/store';
import type { Conversation, Member } from '../../data/types';
import { ChatDialogHost, closeChatDialogs, openConversationSettings } from './host';

vi.mock('../../data/api', () => ({
  chatApi: {
    conversations: vi.fn(),
    rename: vi.fn(),
    setAvatar: vi.fn(),
    mute: vi.fn(),
    addMember: vi.fn(),
    removeMember: vi.fn(),
    leave: vi.fn(),
    deleteConversation: vi.fn(),
  },
  avatarUrl: (username: string) => `/api/avatar/${username}`,
}));

vi.mock('@lib/legacy/chat/e2e', () => ({
  isEnvelope: () => false,
  e2eSupported: () => false,
  initE2E: vi.fn(),
  decryptText: vi.fn(),
  ensureConversationKey: vi.fn(),
  requestKeyShare: vi.fn(),
}));

vi.mock('@shell', () => ({ navigate: vi.fn() }));

function member(username: string, accepted = 1): Member {
  return { username, display_name: username.charAt(0).toUpperCase() + username.slice(1), accepted };
}

const BASE = {
  request: null,
  muted: false,
  updated_at: '2026-12-01T10:00:00Z',
  unread: 0,
  last_preview: '',
  last_type: null,
  last_e2e: null,
  avatar_url: '',
} as const;

function group(): Conversation {
  return {
    ...BASE,
    id: 'g1',
    kind: 'group',
    title: 'Q3 planning',
    peer_username: 'Q3 planning',
    peer_display_name: 'Q3 planning',
    members: [member('ana'), member('ben'), member('cleo'), member('dan', 0)],
  };
}

function dm(id: string, peer: string): Conversation {
  return { ...BASE, id, kind: 'dm', title: '', peer_username: peer, peer_display_name: peer.toUpperCase(), members: [member('ana'), member(peer)] };
}

const current = (id: string): Conversation | undefined => conversations.value.find((c) => c.id === id);

function inDialog(title: string): HTMLElement {
  const dialog = screen.getByRole('heading', { name: title }).closest('dialog');
  if (!dialog) throw new Error(`no dialog titled ${title}`);
  return dialog;
}

beforeEach(() => {
  me.value = 'ana';
  activeId.value = '';
  presence.value = new Map([
    ['ben', true],
    ['cleo', false],
  ]);
  conversations.value = [group(), dm('d-ben', 'ben'), dm('d-eve', 'eve')];
  vi.mocked(chatApi.conversations).mockImplementation(() => Promise.resolve({ conversations: [...conversations.value] }));
  render(
    <>
      <ChatDialogHost />
      <DialogHost />
      <Toaster />
    </>,
  );
});

afterEach(() => {
  closeChatDialogs();
  toasts.value = [];
});

async function openGroup(): Promise<{ done: () => boolean }> {
  let finished = false;
  act(() => {
    void openConversationSettings('g1').then(() => (finished = true));
  });
  await screen.findByRole('heading', { name: 'Group details' });
  return { done: () => finished };
}

describe('group details', () => {
  it('lists people with who is invited and who is online', async () => {
    await openGroup();
    expect(screen.getByText('People (4)')).toBeTruthy();
    expect(screen.getByText('1 online')).toBeTruthy();
    expect(screen.getByText('@dan · Invited')).toBeTruthy();
    expect(screen.getByText('@ben · Online')).toBeTruthy();
    expect(screen.getByText('@ana · You')).toBeTruthy();
    // No button removes me.
    expect(screen.queryByRole('button', { name: 'Remove Ana from the group' })).toBeNull();
  });

  it('renames the group (up to 80 characters) and updates the list', async () => {
    vi.mocked(chatApi.rename).mockResolvedValue({ conversation: { ...group(), title: 'Q4 planning' } });
    await openGroup();
    const field = screen.getByLabelText('Group name');
    expect(field.getAttribute('maxlength')).toBe('80');
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.input(field, { target: { value: ' Q4 planning ' } });
    fireEvent.click(save);
    await waitFor(() => expect(current('g1')?.title).toBe('Q4 planning'));
    expect(chatApi.rename).toHaveBeenCalledWith('g1', 'Q4 planning');
  });

  it('refuses an empty name', async () => {
    await openGroup();
    fireEvent.input(screen.getByLabelText('Group name'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Type a name.')).toBeTruthy();
    expect(chatApi.rename).not.toHaveBeenCalled();
  });

  it('checks the photo before uploading it, then shows the new one', async () => {
    vi.mocked(chatApi.setAvatar).mockResolvedValue({ ok: true, conversation: { ...group(), avatar_url: '/api/chat/conversations/g1/avatar?v=2' } });
    await openGroup();
    const input = screen.getByTestId('group-photo-input');
    fireEvent.change(input, { target: { files: [new File(['gif'], 'party.gif', { type: 'image/gif' })] } });
    expect(await screen.findByText('Use a JPEG, PNG or WebP image.')).toBeTruthy();
    const huge = new File(['x'], 'huge.png', { type: 'image/png' });
    Object.defineProperty(huge, 'size', { value: 11 * 1024 * 1024 });
    fireEvent.change(input, { target: { files: [huge] } });
    expect(await screen.findByText('That image is over 10 MB. Pick a smaller one.')).toBeTruthy();
    expect(chatApi.setAvatar).not.toHaveBeenCalled();

    const photo = new File(['png'], 'team.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [photo] } });
    await waitFor(() => expect(current('g1')?.avatar_url).toBe('/api/chat/conversations/g1/avatar?v=2'));
    expect(chatApi.setAvatar).toHaveBeenCalledWith('g1', photo);
    expect(await screen.findByRole('button', { name: 'View group photo' })).toBeTruthy();
  });

  it('mutes at once and undoes it when the server refuses', async () => {
    vi.mocked(chatApi.mute).mockRejectedValueOnce(new EngineError({ code: 'offline', message: 'down' }));
    await openGroup();
    const toggle = screen.getByRole('switch', { name: /Mute notifications/ });
    fireEvent.click(toggle);
    expect(current('g1')?.muted).toBe(true);
    await waitFor(() => expect(current('g1')?.muted).toBe(false));
    expect(await screen.findByText(/Couldn't change notifications/)).toBeTruthy();

    vi.mocked(chatApi.mute).mockResolvedValue({ muted: true });
    fireEvent.click(screen.getByRole('switch', { name: /Mute notifications/ }));
    await waitFor(() => expect(chatApi.mute).toHaveBeenLastCalledWith('g1', true));
    expect(current('g1')?.muted).toBe(true);
  });

  it('adds one of my contacts, and shows why the server refused someone else', async () => {
    vi.mocked(chatApi.addMember).mockResolvedValueOnce({ conversation: { ...group(), members: [...group().members, member('eve', 0)] } });
    await openGroup();
    const input = screen.getByRole('combobox', { name: 'Add someone' });
    fireEvent.input(input, { target: { value: 'ev' } });
    fireEvent.click(await screen.findByRole('option', { name: /EVE/ }));
    await waitFor(() => expect(current('g1')?.members.map((m) => m.username)).toContain('eve'));
    expect(chatApi.addMember).toHaveBeenCalledWith('g1', 'eve');
    // Names the list knew are kept (the server's reply repeats usernames).
    expect(current('g1')?.members.find((m) => m.username === 'ben')?.display_name).toBe('Ben');

    vi.mocked(chatApi.addMember).mockRejectedValueOnce(
      new EngineError({ code: 'forbidden', status: 403, message: 'You can only add someone you are connected with.' }),
    );
    fireEvent.input(input, { target: { value: 'zed' } });
    fireEvent.click(await screen.findByRole('option', { name: /zed/ }));
    expect(await screen.findByText('You can only add someone you are connected with.')).toBeTruthy();
  });

  it('removes someone after asking', async () => {
    vi.mocked(chatApi.removeMember).mockResolvedValue({ removed: true });
    await openGroup();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Cleo from the group' }));
    await screen.findByRole('heading', { name: 'Remove Cleo from the group?' });
    fireEvent.click(within(inDialog('Remove Cleo from the group?')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(current('g1')?.members.map((m) => m.username)).toEqual(['ana', 'ben', 'dan']));
    expect(chatApi.removeMember).toHaveBeenCalledWith('g1', 'cleo');
  });

  it('leaves the group after asking, and leaves its screen', async () => {
    vi.mocked(chatApi.leave).mockResolvedValue({ removed: true });
    activeId.value = 'g1';
    const view = await openGroup();
    fireEvent.click(screen.getByRole('button', { name: 'Leave group' }));
    await screen.findByRole('heading', { name: 'Leave this group?' });
    fireEvent.click(within(inDialog('Leave this group?')).getByRole('button', { name: 'Leave group' }));
    await waitFor(() => expect(view.done()).toBe(true));
    expect(chatApi.leave).toHaveBeenCalledWith('g1');
    expect(current('g1')).toBeUndefined();
    expect(navigate).toHaveBeenCalledWith('/chat');
  });

  it('keeps the group when leaving is cancelled', async () => {
    await openGroup();
    fireEvent.click(screen.getByRole('button', { name: 'Leave group' }));
    await screen.findByRole('heading', { name: 'Leave this group?' });
    fireEvent.click(within(inDialog('Leave this group?')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Leave this group?' })).toBeNull());
    expect(chatApi.leave).not.toHaveBeenCalled();
    expect(current('g1')).toBeDefined();
  });
});

describe('direct chat details', () => {
  it('shows the other person and deletes the conversation after asking', async () => {
    vi.mocked(chatApi.deleteConversation).mockResolvedValue({ ok: true, deleted: true });
    let finished = false;
    act(() => {
      void openConversationSettings('d-ben').then(() => (finished = true));
    });
    await screen.findByRole('heading', { name: 'Chat details' });
    expect(screen.getByText('BEN')).toBeTruthy();
    expect(screen.getByText('@ben')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('Online');
    fireEvent.click(screen.getByRole('button', { name: 'Delete chat' }));
    await screen.findByRole('heading', { name: 'Delete this conversation?' });
    expect(screen.getByText(/removed for both of you/)).toBeTruthy();
    fireEvent.click(within(inDialog('Delete this conversation?')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(finished).toBe(true));
    expect(chatApi.deleteConversation).toHaveBeenCalledWith('d-ben');
    expect(current('d-ben')).toBeUndefined();
  });

  it('opens the profile photo large', async () => {
    act(() => {
      void openConversationSettings('d-ben');
    });
    fireEvent.click(await screen.findByRole('button', { name: 'View profile photo' }));
    expect(await screen.findByRole('img', { name: 'BEN' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'BEN' }).getAttribute('src')).toBe('/api/avatar/ben');
  });

  it('says so when the conversation is gone', async () => {
    act(() => {
      void openConversationSettings('nope');
    });
    expect(await screen.findByText('This chat is gone')).toBeTruthy();
  });
});
