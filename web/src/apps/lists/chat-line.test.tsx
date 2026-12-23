// A task sent to a chat on its own (the Planner, a line's "Send to chat"):
// the picker posts a line card through chat's cards route, which links
// nothing (no /refs call, so nobody gets the list). In an end-to-end chat the
// card goes in sealed from this device, with the words; without keys here it
// says so and stays open. From an end-to-end list into a plain chat, no words
// go, and the picker says that too.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import { Toaster, toasts } from '@kit/toast';
import type * as ShellApi from '@shell';

const hoisted = vi.hoisted(() => ({
  urls: [] as string[],
  sealed: new Set<string>(),
  post: vi.fn((_conversationId: string, _card: { kind: string; id: string; title: string }, _words: { title: string; body: string }) => Promise.resolve(true)),
}));

vi.mock('@shell', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellApi>()),
  navigate: (url: string) => hoisted.urls.push(url),
  useMe: () => ({ user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: { lists: true, direct_messages: true }, flags: { planner: true }, build: 'test' }),
}));
vi.mock('./e2ee/chat', () => ({ chatName: (_id: string, title: string) => title, postSealedCard: hoisted.post }));
vi.mock('./data/store', () => ({ isSealedList: (id: string) => hoisted.sealed.has(id), nudge: () => Promise.resolve() }));

const { sendLineToChat } = await import('./ui/ChatShare');

/** [method path, body] of every call to chat's routes. */
let calls: [string, unknown][];

function serve() {
  const server = new FakeJmap();
  server.route('GET', '/api/chat/conversations', () => ({
    conversations: [
      { id: 'c1', title: 'Family', e2ee: 'plain' },
      { id: 'c2', title: 'Close friends', e2ee: 'e2e' },
    ],
  }));
  for (const id of ['c1', 'c2']) {
    for (const path of [`/api/chat/conversations/${id}/cards`, `/api/chat/conversations/${id}/refs`]) {
      server.route('POST', path, ({ body }) => {
        calls.push([`POST ${path}`, body]);
        return { message: { id: 'm1' } };
      });
    }
  }
  startTestEngine({ server, sources: [] });
}

function open(listId = 'L1') {
  render(
    <>
      <DialogHost />
      <Toaster />
    </>,
  );
  return sendLineToChat({ id: listId, title: 'Trip' }, { id: 'i1', title: 'Book the hall' });
}

async function picker(): Promise<HTMLElement> {
  const dialog = await screen.findByRole('dialog', { name: 'Send the task to a chat' });
  await within(dialog).findByRole('combobox', { name: 'Chat' });
  return dialog;
}

describe('sending a task to a chat', () => {
  beforeEach(() => {
    calls = [];
    hoisted.urls.length = 0;
    hoisted.sealed.clear();
    hoisted.post.mockClear();
    toasts.value = [];
    serve();
  });
  afterEach(() => {
    cleanup();
    stopEngine();
  });

  it('posts a card of that line to a plain chat, linking nothing', async () => {
    const done = open();
    const dialog = await picker();
    expect(within(dialog).getByText(/It doesn't give them the list/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await done;
    // Only the card: the server names it from the line itself, so no words go with it.
    expect(calls).toEqual([['POST /api/chat/conversations/c1/cards', { kind: 'line', id: 'i1' }]]);
    expect(hoisted.post).not.toHaveBeenCalled();
    await waitFor(() => expect(toasts.value.map((toast) => toast.message)).toContain('Sent to the chat.'));
    const sent = toasts.value.find((toast) => toast.message === 'Sent to the chat.');
    await sent?.action?.run();
    expect(hoisted.urls).toEqual(['/chat?c=c1']);
  });

  it('seals the card on this device for an end-to-end chat', async () => {
    const done = open();
    const dialog = await picker();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Chat' }), { target: { value: 'c2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await done;
    expect(hoisted.post).toHaveBeenCalledWith('c2', { kind: 'line', id: 'i1', title: 'Book the hall' }, { title: 'Ana', body: 'Shared a task: Book the hall' });
    expect(calls).toEqual([]);
  });

  it('says so, and stays open, when this device has no keys for an end-to-end chat', async () => {
    hoisted.post.mockResolvedValueOnce(false);
    const done = open();
    const dialog = await picker();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Chat' }), { target: { value: 'c2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(toasts.value.map((toast) => toast.message)).toContain('This chat is end-to-end. Turn on end-to-end encryption on this device to send to it.'));
    expect(screen.getByRole('dialog', { name: 'Send the task to a chat' })).toBeTruthy();
    expect(calls).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await done;
  });

  it('tells you an end-to-end list sends no words to a plain chat', async () => {
    hoisted.sealed.add('L1');
    const done = open();
    const dialog = await picker();
    expect(within(dialog).getByText(/the task's words stay out of the chat/)).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Chat' }), { target: { value: 'c2' } });
    expect(within(dialog).queryByText(/the task's words stay out of the chat/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await done;
  });
});
