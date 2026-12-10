// Forwarding messages and sending items to chats: picking up to 20 chats,
// re-encrypting per chat, and showing each chat's result.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineError } from '@engine';
import { DialogHost } from '@kit/dialog';
import { Toaster, toasts } from '@kit/toast';
import { encryptText } from '@lib/legacy/chat/e2e';
import { chatApi } from '../../data/api';
import { texts } from '../../data/decrypt';
import { ensureKey, SendError } from '../../data/send';
import { conversations, listStatus, me, thread } from '../../data/store';
import type * as SendModule from '../../data/send';
import type { Conversation, Message } from '../../data/types';
import { forwardMessages } from './forward';
import { ChatDialogHost, closeChatDialogs, openForward, openSendToChat } from './host';

vi.mock('../../data/api', () => ({
  chatApi: { conversations: vi.fn(), forward: vi.fn(), addRef: vi.fn() },
  avatarUrl: (username: string) => `/api/avatar/${username}`,
  uploadAttachments: vi.fn(),
}));

vi.mock('@lib/legacy/chat/e2e', () => ({
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  e2eSupported: () => true,
  initE2E: vi.fn(),
  decryptText: vi.fn(),
  encryptText: vi.fn(),
  ensureConversationKey: vi.fn(),
  hasConversationKey: vi.fn(),
  mentionsIn: vi.fn(),
  requestKeyShare: vi.fn(),
}));

vi.mock('../../data/send', async (original) => ({ ...(await original<typeof SendModule>()), ensureKey: vi.fn() }));

function dm(id: string, peer: string, request: Conversation['request'] = null): Conversation {
  return {
    id,
    kind: 'dm',
    title: '',
    peer_username: peer,
    peer_display_name: peer.charAt(0).toUpperCase() + peer.slice(1),
    members: [
      { username: 'ana', accepted: 1 },
      { username: peer, accepted: 1 },
    ],
    request,
    muted: false,
    updated_at: '2026-12-01T10:00:00Z',
    unread: 0,
    last_preview: '',
    last_type: null,
    last_e2e: null,
    avatar_url: '',
  };
}

function message(id: string, e2e = false): Message {
  return {
    id,
    conversation_id: 'src',
    sender_username: 'ben',
    msg_type: 'text',
    body: e2e ? '' : 'Lunch at noon?',
    metadata: e2e ? { e2e: { v: 1, iv: 'i', ct: 'c' } } : {},
    reply_to_id: null,
    edited_at: null,
    created_at: '2026-12-01T10:00:00Z',
    reactions: [],
    e2e: e2e ? { v: 1, iv: 'i', ct: 'c' } : null,
  } as unknown as Message;
}

beforeEach(() => {
  me.value = 'ana';
  conversations.value = [dm('src', 'ben'), dm('d-cleo', 'cleo'), dm('d-dan', 'dan'), dm('d-zed', 'zed', 'outgoing')];
  thread('src').messages.value = [message('m-plain'), message('m-secret', true), message('m-broken', true)];
  texts.value = new Map([
    ['m-secret', { body: '<b>Plan</b> for Friday', state: 'ok', stamp: '2026-12-01T10:00:00Z' }],
    ['m-broken', { body: '', state: 'failed', stamp: '' }],
  ]);
  vi.mocked(chatApi.conversations).mockImplementation(() => Promise.resolve({ conversations: [...conversations.value] }));
  vi.mocked(ensureKey).mockResolvedValue(undefined);
  vi.mocked(encryptText).mockImplementation((conv: string, text: string) => Promise.resolve({ v: 1, iv: `iv-${conv}`, ct: `ct-${text}` }));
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

const tick = (name: RegExp): void => {
  fireEvent.click(screen.getByRole('checkbox', { name }));
};

describe('forward', () => {
  it('offers only chats I can post in, and forwards a plain message as it is', async () => {
    vi.mocked(chatApi.forward).mockResolvedValue({
      results: [
        { conversation_id: 'd-cleo', ok: true },
        { conversation_id: 'd-dan', ok: true },
      ],
    });
    let finished = false;
    act(() => {
      void openForward('src', ['m-plain']).then(() => (finished = true));
    });
    await screen.findByRole('heading', { name: 'Forward message' });
    // Not the chat it comes from, nor one still waiting for acceptance.
    expect(screen.queryByRole('checkbox', { name: /Ben/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /Zed/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Forward' }).hasAttribute('disabled')).toBe(true);
    tick(/Cleo/);
    tick(/Dan/);
    expect(screen.getByText('2 of 20 chosen')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    await waitFor(() => expect(finished).toBe(true));
    expect(chatApi.forward).toHaveBeenCalledWith('src', 'm-plain', ['d-cleo', 'd-dan'], undefined);
    expect(await screen.findByText('Forwarded to 2 of your chats.')).toBeTruthy();
  });

  it('filters the chats by name', async () => {
    act(() => {
      void openForward('src', ['m-plain']);
    });
    fireEvent.input(await screen.findByRole('searchbox', { name: 'Find a chat' }), { target: { value: 'cle' } });
    expect(screen.getByRole('checkbox', { name: /Cleo/ })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Dan/ })).toBeNull();
    fireEvent.input(screen.getByRole('searchbox', { name: 'Find a chat' }), { target: { value: 'nobody' } });
    expect(screen.getByText('No chats match “nobody”')).toBeTruthy();
  });

  it('re-encrypts an encrypted message for each chat with its own key', async () => {
    vi.mocked(chatApi.forward).mockResolvedValue({ results: [{ conversation_id: 'd-cleo', ok: true }] });
    act(() => {
      void openForward('src', ['m-secret']);
    });
    await screen.findByRole('heading', { name: 'Forward message' });
    tick(/Cleo/);
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    await waitFor(() => expect(chatApi.forward).toHaveBeenCalled());
    expect(ensureKey).toHaveBeenCalledWith('d-cleo');
    expect(chatApi.forward).toHaveBeenCalledWith('src', 'm-secret', ['d-cleo'], {
      'd-cleo': { v: 1, iv: 'iv-d-cleo', ct: 'ct-<b>Plan</b> for Friday' },
    });
  });

  it("keeps a message that didn't decrypt here, and says why on each chat", async () => {
    act(() => {
      void openForward('src', ['m-broken']);
    });
    await screen.findByRole('heading', { name: 'Forward message' });
    tick(/Cleo/);
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    expect(await screen.findByText("This message couldn't be decrypted here, so it can't be forwarded.")).toBeTruthy();
    expect(chatApi.forward).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('shows which chats failed and keeps only those ticked', async () => {
    vi.mocked(chatApi.forward).mockResolvedValue({
      results: [
        { conversation_id: 'd-cleo', ok: true },
        { conversation_id: 'd-dan', ok: false, error: 'Chat request pending' },
      ],
    });
    let finished = false;
    act(() => {
      void openForward('src', ['m-plain', 'm-secret']).then(() => (finished = true));
    });
    await screen.findByRole('heading', { name: 'Forward 2 messages' });
    tick(/Cleo/);
    tick(/Dan/);
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    expect(await screen.findAllByText('Chat request pending')).toHaveLength(1);
    expect(screen.getByText('Sent')).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /Cleo/ }).checked).toBe(false);
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /Dan/ }).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(finished).toBe(true));
  });

  it('lets at most 20 chats be chosen', async () => {
    conversations.value = [dm('src', 'ben'), ...Array.from({ length: 21 }, (_, at) => dm(`c${at}`, `user${String(at).padStart(2, '0')}`))];
    act(() => {
      void openForward('src', ['m-plain']);
    });
    await screen.findByRole('heading', { name: 'Forward message' });
    const boxes = screen.getAllByRole<HTMLInputElement>('checkbox');
    expect(boxes).toHaveLength(21);
    for (const box of boxes.slice(0, 20)) fireEvent.click(box);
    expect(boxes[20]?.disabled).toBe(true);
    expect(screen.getByText("20 of 20 chosen: that's the most at once.")).toBeTruthy();
  });

  it('reports a chat whose key never came', async () => {
    vi.mocked(ensureKey).mockRejectedValue(new SendError('Could not encrypt this message.', 'no-key'));
    const outcomes = await forwardMessages('src', ['m-secret'], ['d-cleo']);
    expect(outcomes.get('d-cleo')).toEqual({ ok: false, error: "This chat's encryption key isn't on this device yet. Try again in a moment." });
    expect(chatApi.forward).not.toHaveBeenCalled();
  });
});

describe('send to chat', () => {
  it('loads the chat list first on a page that had not', async () => {
    const list = [...conversations.value];
    conversations.value = [];
    listStatus.value = 'idle';
    let answer: ((value: { conversations: Conversation[] }) => void) | undefined;
    vi.mocked(chatApi.conversations).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    act(() => {
      void openSendToChat([{ kind: 'meet.room', id: 'room-1', title: 'Weekly sync' }]);
    });
    expect(await screen.findByRole('status', { name: 'Loading your chats…' })).toBeTruthy();
    // "Loading" can show before the dialog's effect asks for the list.
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    await act(async () => {
      answer?.({ conversations: list });
      await Promise.resolve();
    });
    expect(await screen.findByRole('checkbox', { name: /Cleo/ })).toBeTruthy();
    expect(chatApi.conversations).toHaveBeenCalledTimes(1);
  });

  it('links a meeting into each chat picked and resolves how many got it', async () => {
    vi.mocked(chatApi.addRef).mockResolvedValue({ ref: { kind: 'meet', id: 'room-1' } });
    let count: number | undefined;
    act(() => {
      void openSendToChat([{ kind: 'meet.room', id: 'room-1', title: 'Weekly sync' }]).then((n) => (count = n));
    });
    await screen.findByRole('heading', { name: 'Send to chat' });
    expect(screen.getByText('Sharing: Weekly sync')).toBeTruthy();
    // Every chat I can post in, including the one a forward would skip.
    tick(/Ben/);
    tick(/Cleo/);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(count).toBe(2));
    expect(chatApi.addRef).toHaveBeenCalledWith('src', { kind: 'meet', id: 'room-1' });
    expect(chatApi.addRef).toHaveBeenCalledWith('d-cleo', { kind: 'meet', id: 'room-1' });
  });

  it('counts only the chats that got it when some failed', async () => {
    vi.mocked(chatApi.addRef).mockImplementation((cid: string) =>
      cid === 'd-dan'
        ? Promise.reject(new EngineError({ code: 'bad_request', status: 400, message: 'Unknown kind' }))
        : Promise.resolve({ ref: { kind: 'meet', id: 'room-1' } }),
    );
    let count: number | undefined;
    act(() => {
      void openSendToChat([{ kind: 'meet.room', id: 'room-1' }]).then((n) => (count = n));
    });
    await screen.findByRole('heading', { name: 'Send to chat' });
    tick(/Cleo/);
    tick(/Dan/);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Unknown kind')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(count).toBe(1));
  });

  it("says when nothing picked can go to a chat, and resolves 0 when closed", async () => {
    let count: number | undefined;
    act(() => {
      void openSendToChat([{ kind: 'files.path', id: 'docs/a.txt' }]).then((n) => (count = n));
    });
    expect(await screen.findByText("These can't be sent to a chat")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(count).toBe(0));
  });
});
