// One conversation on screen: bubbles, receipts, requests, my pending sends,
// replies and select-and-delete.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '@kit/dialog';
import type { CallState } from '@lib/legacy/chat/calls';
import { decryptText } from '@lib/legacy/chat/e2e';
import { conv, member, msg, sealed } from '../test-fixtures';
import { chatApi } from '../data/api';
import { setDecryptUser } from '../data/decrypt';
import { setRefs } from '../data/refs';
import { setupFakeRefs } from '@kit/ref/testing';
import { actionContext, registerActions } from '@actions';
import type { ActionContext } from '@contracts/actions';
import { addLocal, conversations, me, thread, updateLocal } from '../data/store';
import type { Conversation, Message, Receipt } from '../data/types';
import { composerFor, trackUpload } from './composer-state';
import { selectMode } from './MessageList';
import { Thread } from './Thread';
import { navigate } from '@shell';

const sent: Record<string, unknown>[] = [];

vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    isOpen: () => true,
    send: (frame: Record<string, unknown>) => {
      sent.push(frame);
      return true;
    },
    subscribe: () => () => undefined,
    whenOpen: () => Promise.resolve(true),
    wake: () => undefined,
  }),
}));
vi.mock('@lib/legacy/chat/e2e', () => ({
  e2eSupported: () => true,
  initE2E: vi.fn(() => Promise.resolve({})),
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  hasConversationKey: () => true,
  ensureConversationKey: vi.fn(() => Promise.reject(new Error('no key'))),
  requestKeyShare: vi.fn(),
  encryptText: vi.fn(() => Promise.resolve({ v: 1, iv: 'iv', ct: 'x' })),
  decryptText: vi.fn(),
  mentionsIn: () => [],
}));
vi.mock('../data/api', () => ({
  chatApi: {
    messages: vi.fn(),
    answerRequest: vi.fn(() => Promise.resolve({ ok: true })),
    remove: vi.fn(() => Promise.resolve({ deleted: true })),
    read: vi.fn(() => Promise.resolve({ ok: true })),
    refs: vi.fn(() => Promise.resolve({ refs: [] })),
    conversations: vi.fn(() => Promise.resolve({ conversations: [] })),
  },
  fileUrl: (c: string, m: string, i: number) => `/api/chat/conversations/${c}/messages/${m}/file?i=${i}`,
  attachmentName: (a: { original_name?: string }) => a.original_name ?? 'file',
  avatarUrl: (u: string) => `/api/avatar/${u}`,
  uploadAttachments: vi.fn(),
}));
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), navigate: vi.fn() }));
vi.mock('./dialogs/host', () => ({
  openForward: vi.fn(() => Promise.resolve()),
  openImageViewer: vi.fn(),
  openConversationSettings: vi.fn(() => Promise.resolve()),
  openGroupCall: vi.fn(),
  openKeyBackup: vi.fn(),
  openChatSearch: vi.fn(),
  openNewChat: vi.fn(),
  openNewGroup: vi.fn(),
}));

const IDLE: CallState = { phase: 'idle', mode: 'audio', callId: '', conversationId: '', incoming: null, minimized: false, status: '', ending: false };
let seq = 0;

function pointer(name: string, x: number, y: number, pointerType = 'touch'): PointerEvent {
  return new PointerEvent(name, { bubbles: true, cancelable: true, pointerId: 1, pointerType, button: 0, clientX: x, clientY: y, isPrimary: true });
}

function messageRow(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-msg-id="${id}"]`);
  if (!found) throw new Error(`no message ${id}`);
  return found;
}

function swipe(id: string, dx: number, dy = 0, pointerType = 'touch'): void {
  const el = messageRow(id);
  fireEvent(el, pointer('pointerdown', 80, 30, pointerType));
  fireEvent(el, pointer('pointermove', 80 + dx, 30 + dy, pointerType));
  fireEvent(el, pointer('pointerup', 80 + dx, 30 + dy, pointerType));
}

function show(patch: Partial<Conversation>, messages: Message[], receipts: Receipt[] = []): Conversation {
  seq += 1;
  const c = conv(`t${seq}`, patch);
  conversations.value = [c];
  vi.mocked(chatApi.messages).mockResolvedValue({ messages: messages.map((m) => ({ ...m, conversation_id: c.id })), pins: [], receipts });
  render(
    <>
      <Thread id={c.id} jumpTo="" call={IDLE} />
      <DialogHost />
    </>,
  );
  return c;
}

describe('Thread', () => {
  beforeEach(() => {
    me.value = 'ana';
    setDecryptUser('ana');
    sent.length = 0;
  });

  afterEach(() => {
    selectMode.value = null;
  });

  it('shows the conversation with "Seen" under my last message', async () => {
    show({}, [msg('m1', '', 'ben', { body: 'hi ana' }), msg('m2', '', 'ana', { body: 'hi ben' })], [{ username: 'ben', last_read_id: 'm2' }]);
    expect(await screen.findByText('hi ana')).toBeTruthy();
    expect(screen.getByText('hi ben')).toBeTruthy();
    expect(screen.getByText('Seen')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Details for Ben' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: /Ben/ })).toBeTruthy();
  });

  it("names a group in the composer by its sealed name once it opens, not by its members", async () => {
    const { titles } = await import('../e2ee/state');
    const name = `e2e1.1.${'i'.repeat(16)}.${'c'.repeat(30)}`;
    show({ kind: 'group', title: name, members: [member('ana'), member('ben'), member('cleo')] }, []);
    expect(await screen.findByRole('textbox', { name: /^Message Ben, Cleo$/ })).toBeTruthy();
    titles.value = new Map([[name, 'Family']]);
    expect(await screen.findByRole('textbox', { name: 'Message Family' })).toBeTruthy();
    titles.value = new Map();
  });

  it('shows pictures, files, folders and voice, with Download all and Save all when there are several', async () => {
    const attachments = [
      { original_name: 'cat.png', media_kind: 'image' },
      { original_name: 'notes.pdf', size_bytes: 2048 },
      { original_name: 'Photos', media_kind: 'folder' },
      { original_name: 'voice_1.webm', media_kind: 'voice' },
    ];
    const c = show({}, [msg('m1', '', 'ben', { body: '', metadata: { attachments } })]);
    expect(await screen.findByRole('button', { name: /cat\.png/ })).toBeTruthy();
    expect(screen.getByText('notes.pdf')).toBeTruthy();
    expect(screen.getByText('2.0 KB')).toBeTruthy();
    expect(screen.getByText('Photos/')).toBeTruthy();
    expect(document.querySelector('audio')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Download all' }).getAttribute('href')).toBe(`/api/chat/conversations/${c.id}/messages/m1/file?i=0&i=1&i=2&i=3&dl=1`);
    expect(screen.getByRole('button', { name: 'Save all to your files' })).toBeTruthy();
  });

  it('offers voice, video and group calls when calls are on, and shows missed-call notes', async () => {
    const g = globalThis as { __AIRD_CALLS_ENABLED__?: boolean };
    g.__AIRD_CALLS_ENABLED__ = true;
    try {
      show({ kind: 'group', title: 'Q3 planning' }, [msg('m1', '', 'ben', { msg_type: 'missed', body: '' })]);
      expect(await screen.findByText('Missed call')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Voice call' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Video call' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Group call' })).toBeTruthy();
    } finally {
      delete g.__AIRD_CALLS_ENABLED__;
    }
  });

  it('separates days, marks edits, and jumps to the newest pin', async () => {
    seq += 1;
    const c = conv(`t${seq}`, {});
    conversations.value = [c];
    const now = new Date().toISOString();
    vi.mocked(chatApi.messages).mockResolvedValue({
      messages: [msg('m1', c.id, 'ben', { body: 'last week', created_at: '2026-12-01T10:00:01Z' }), msg('m2', c.id, 'ben', { body: 'today', created_at: now, edited_at: now })],
      pins: [{ message_id: 'm1', preview: 'last week' }],
      receipts: [],
    });
    render(<Thread id={c.id} jumpTo="" call={IDLE} />);
    expect(await screen.findByText('today')).toBeTruthy();
    const days = screen.getAllByRole('separator').map((day) => day.textContent);
    expect(days).toHaveLength(2);
    expect(days[1]).toBe('Today');
    expect(screen.getByText('edited')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Pinned \(1\)/ }));
    await waitFor(() => expect(document.querySelector('[data-msg-id="m1"]')?.classList.contains('chat-msg-highlight')).toBe(true));
  });

  it('answers a chat request from the banner, with no composer until then', async () => {
    const c = show({ request: 'incoming' }, []);
    const banner = await screen.findByRole('region', { name: 'Chat request' });
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(within(banner).getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(chatApi.answerRequest).toHaveBeenCalledWith(c.id, 'accept'));
  });

  it('notes a message it cannot decrypt instead of showing nothing', async () => {
    vi.mocked(decryptText).mockRejectedValue(new Error('no key'));
    show({}, [sealed('m1', '', 'ben')]);
    expect(await screen.findByText("Couldn't decrypt this message")).toBeTruthy();
  });

  it('offers Retry for a text that did not go, and Stop for an upload', async () => {
    const c = show({}, []);
    await screen.findByText('No messages yet. Say hello.');
    const failed = addLocal({ conversationId: c.id, kind: 'text', body: 'try again', replyTo: null });
    updateLocal(c.id, failed.id, { state: 'failed', error: 'offline' });
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(sent.some((f) => f['type'] === 'chat_send')).toBe(true));
    const upload = trackUpload(c.id);
    addLocal({ conversationId: c.id, kind: 'files', body: '', replyTo: null, files: [{ name: 'a.pdf', size: 3, type: 'application/pdf' }], progress: 0.3 });
    expect(await screen.findByText('Uploading 30%')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(upload.signal.aborted).toBe(true);
  });

  it('replies to a message from its tools', async () => {
    const c = show({}, [msg('m1', '', 'ben', { body: 'lunch?' })]);
    await screen.findByText('lunch?');
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
    expect(composerFor(c.id).reply.value).toEqual({ id: 'm1', quote: 'lunch?' });
  });

  it('shows poll, list and meeting cards with a link to each, and the Forwarded label', async () => {
    show({}, [
      msg('m1', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'poll', id: 'p1', title: 'Lunch', snapshot: { total_votes: 3 } } } }),
      msg('m2', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'list', id: 'l1', title: 'Groceries', snapshot: { done: 2, total: 5 } } } }),
      msg('m3', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'meet', id: 'k1', title: 'Standup', snapshot: { live: true } } } }),
      msg('m4', '', 'ben', { body: 'passed on', forwarded_from: { username: 'cleo' } }),
    ]);
    expect(await screen.findByText('3 vote(s)')).toBeTruthy();
    expect(screen.getByText('2/5 done')).toBeTruthy();
    expect(screen.getByText('Live')).toBeTruthy();
    expect(screen.getByText('Forwarded')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View in lists' }));
    expect(navigate).toHaveBeenLastCalledWith('/lists?id=l1');
    fireEvent.click(screen.getAllByRole('button', { name: 'Open full page' })[1]!);
    expect(navigate).toHaveBeenLastCalledWith('/meet?id=k1');
  });

  it('says under a list or poll card who can open it, from the chat’s refs', async () => {
    const refs = [
      { kind: 'list', id: 'l1', title: 'Groceries', access: 'chat-live', follow: true, group: true },
      { kind: 'poll', id: 'p1', title: 'Lunch', access: 'public', group: true },
      { kind: 'list', id: 'l2', title: 'Trip', access: 'chat', group: true },
      { kind: 'list', id: 'l4', title: 'Gifts', access: 'people', group: true },
    ] as const;
    // The shelf loads them too (it always does now: pins).
    vi.mocked(chatApi.refs).mockResolvedValue({ refs: [...refs] });
    const c = show({ kind: 'group', title: 'Family' }, [
      msg('m1', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'list', id: 'l1', title: 'Groceries', snapshot: { done: 2, total: 5 } } } }),
      msg('m2', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'poll', id: 'p1', title: 'Lunch', snapshot: { total_votes: 3 } } } }),
      msg('m3', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'list', id: 'l2', title: 'Trip', snapshot: { done: 0, total: 1 } } } }),
      msg('m4', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'list', id: 'l3', title: 'Gone', snapshot: { done: 0, total: 0 } } } }),
      msg('m5', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'list', id: 'l4', title: 'Gifts', snapshot: { done: 0, total: 0 } } } }),
    ]);
    setRefs(c.id, refs);
    await screen.findByText('2/5 done');
    const line = (id: string) => messageRow(id).querySelector('.chat-card-access');
    expect(line('m1')?.textContent).toBe('Everyone in this group, now and later');
    expect(line('m1')?.querySelector('svg')?.getAttribute('data-icon')).toBe('users');
    expect(line('m2')?.textContent).toBe('Anyone in Aird with the link');
    expect(line('m2')?.querySelector('svg')?.getAttribute('data-icon')).toBe('globe');
    expect(line('m3')?.textContent).toBe('People in this chat');
    expect(line('m3')?.querySelector('svg')?.getAttribute('data-icon')).toBe('lock');
    // Not linked to this chat any more: no line.
    expect(line('m4')).toBeNull();
    expect(line('m5')?.textContent).toBe('Shared with particular people');
  });

  it("shows a list's and a poll's counts now, from the chat's refs, over the ones from when the card was posted", async () => {
    const refs = [
      { kind: 'list', id: 'l1', title: 'Groceries', access: 'chat', group: true, counts: { done: 1, total: 3 } },
      { kind: 'poll', id: 'p1', title: 'Lunch', access: 'chat', group: true, counts: { total_votes: 4, options: 2 } },
    ] as const;
    vi.mocked(chatApi.refs).mockResolvedValue({ refs: [...refs] });
    const c = show({ kind: 'group', title: 'Family' }, [
      // As an end-to-end chat's quick list was posted: no words, and the counts of an empty list.
      msg('m1', '', 'ana', { msg_type: 'card', body: '', metadata: { card: { kind: 'list', id: 'l1', title: '', snapshot: { done: 0, total: 0 } } } }),
      msg('m2', '', 'ana', { msg_type: 'card', body: '', metadata: { card: { kind: 'poll', id: 'p1', title: '', snapshot: {} } } }),
    ]);
    setRefs(c.id, refs);
    expect(await screen.findByText('1/3 done')).toBeTruthy();
    expect(screen.getByText('4 vote(s)')).toBeTruthy();
    // A line ticked elsewhere: the refs come again (collab_update), and the card follows.
    setRefs(c.id, [{ ...refs[0], counts: { done: 2, total: 3 } }, refs[1]]);
    expect(await screen.findByText('2/3 done')).toBeTruthy();
  });

  it('starts a reply when a message is swiped left or right', async () => {
    const c = show({}, [msg('m1', '', 'ben', { body: 'lunch?' }), msg('m2', '', 'ana', { body: 'dinner?' })]);
    await screen.findByText('lunch?');
    composerFor(c.id).reply.value = null;
    const first = messageRow('m1');
    fireEvent(first, pointer('pointerdown', 80, 30));
    fireEvent(first, pointer('pointermove', 160, 32));
    expect(first.querySelector('.chat-swipe-reply[data-armed][data-side="start"]')).toBeTruthy();
    fireEvent(first, pointer('pointerup', 160, 32));
    expect(composerFor(c.id).reply.value).toEqual({ id: 'm1', quote: 'lunch?' });
    expect(first.querySelector('.chat-swipe-reply')).toBeNull();
    swipe('m2', -80);
    expect(messageRow('m2').querySelector('[data-side="end"]')).toBeNull();
    expect(composerFor(c.id).reply.value).toEqual({ id: 'm2', quote: 'dinner?' });
  });

  it('keeps a scroll, a mouse drag, a voice control, a missed call, and select mode from replying', async () => {
    const c = show({}, [
      msg('m1', '', 'ben', { body: 'lunch?' }),
      msg('m2', '', 'ben', { body: '', metadata: { attachments: [{ original_name: 'voice_1.webm', media_kind: 'voice' }] } }),
      msg('m3', '', 'ben', { msg_type: 'missed', body: '' }),
      msg('m4', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'list', id: 'l1', title: 'Groceries', snapshot: { done: 1, total: 2 } } } }),
    ]);
    await screen.findByText('lunch?');
    composerFor(c.id).reply.value = null;
    swipe('m1', 24);
    swipe('m1', 4, 48);
    swipe('m1', 90, 0, 'mouse');
    const voice = document.querySelector('audio');
    if (!voice) throw new Error('missing voice message');
    fireEvent(voice, pointer('pointerdown', 80, 30));
    fireEvent(voice, pointer('pointermove', 180, 30));
    fireEvent(voice, pointer('pointerup', 180, 30));
    swipe('m3', 90);
    expect(composerFor(c.id).reply.value).toBeNull();
    vi.mocked(navigate).mockClear();
    swipe('m4', 90);
    fireEvent.click(screen.getByRole('button', { name: 'View in lists' }));
    expect(navigate).not.toHaveBeenCalled();
    expect(composerFor(c.id).reply.value).toEqual({ id: 'm4', quote: 'Message' });
    selectMode.value = { convId: c.id, ids: new Set() };
    expect(await screen.findAllByRole('checkbox', { name: 'Select message' })).toHaveLength(3);
    swipe('m1', 90);
    expect(composerFor(c.id).reply.value).toEqual({ id: 'm4', quote: 'Message' });
    fireEvent.click(messageRow('m1'));
    expect(selectMode.value?.ids.has('m1')).toBe(true);
  });

  it('deletes the ticked messages after asking', async () => {
    const c = show({}, [msg('m1', '', 'ana', { body: 'one' }), msg('m2', '', 'ana', { body: 'two' }), msg('m3', '', 'ana', { body: 'three' })]);
    await screen.findByText('three');
    selectMode.value = { convId: c.id, ids: new Set() };
    const boxes = await screen.findAllByRole('checkbox', { name: 'Select message' });
    fireEvent.click(boxes[0]!);
    fireEvent.click(boxes[2]!);
    expect(screen.getByText('2 selected')).toBeTruthy();
    fireEvent.click(within(screen.getByRole('toolbar', { name: 'Selected messages' })).getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete 2 message(s)?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(chatApi.remove).toHaveBeenCalledTimes(2));
    expect(vi.mocked(chatApi.remove).mock.calls.map((call) => call[1])).toEqual(['m1', 'm3']);
    await waitFor(() => expect(thread(c.id).messages.value.map((m) => m.id)).toEqual(['m2']));
  });

  it('steps through the messages that mention me with the @ button, oldest first', async () => {
    const refs = setupFakeRefs({ user: 'ana', items: [{ kind: 'person', name: 'ana', state: 'ok', canOpen: true, title: 'Ana' }] });
    try {
      show({ kind: 'group', title: 'Family', unread: 3 }, [
        msg('m1', '', 'ben', { body: 'old @ana', mentions: ['ana'] }),
        msg('m2', '', 'ben', { body: 'nothing' }),
        msg('m3', '', 'ben', { body: 'hey @ana', mentions: ['ana'] }),
        msg('m4', '', 'ana', { body: 'me @ana', mentions: [] }),
      ]);
      await screen.findByText('nothing');
      // A message that mentions me has a mark at its side; the one before I opened the chat doesn't count as pending.
      expect(messageRow('m3').classList.contains('chat-msg-mentioned')).toBe(true);
      expect(messageRow('m3').hasAttribute('data-mention-me')).toBe(true);
      expect(messageRow('m2').classList.contains('chat-msg-mentioned')).toBe(false);
      await waitFor(() => expect(messageRow('m3').querySelector('.kit-ref-chip.chat-mention-me')).toBeTruthy());
      const jump = await screen.findByRole('button', { name: '1 mention of you: go to it' });
      expect(jump.textContent).toContain('1');
      fireEvent.click(jump);
      await waitFor(() => expect(messageRow('m3').classList.contains('chat-msg-highlight')).toBe(true));
      expect(screen.queryByRole('button', { name: /mention of you/ })).toBeNull();
    } finally {
      refs.cleanup();
    }
  });

  it('pins an email, event or file from the header menu', async () => {
    show({ kind: 'group', title: 'Family' }, [msg('m1', '', 'ben', { body: 'hi' })]);
    await screen.findByText('hi');
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Pin an item to this chat' }));
    expect(await screen.findByRole('dialog', { name: 'Insert a reference' })).toBeTruthy();
  });

  it("offers Add to list in a message's menu when Lists' action is there, with the message as its selection", async () => {
    const run = vi.fn((_ctx: ActionContext) => Promise.resolve());
    const c = show({ kind: 'group', title: 'Family' }, [msg('m1', '', 'ben', { body: 'Bring the tent' }), msg('m2', '', 'ben', { body: 'and the stove' })]);
    await screen.findByText('Bring the tent');
    // No Lists (or not loaded): no entry.
    fireEvent.click(within(messageRow('m1')).getByRole('button', { name: 'More actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Reply' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Add to list' })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'Reply' })).toBeNull());
    const unregister = registerActions([
      {
        id: 'lists.addTo',
        label: 'lists.addTo.label',
        icon: 'list-checks',
        when: (ctx) => ctx.selection.length === 1 && ctx.selection[0]?.kind === 'chat.message',
        run,
      },
    ]);
    try {
      fireEvent.click(within(messageRow('m1')).getByRole('button', { name: 'More actions' }));
      const ref = { kind: 'chat.message', id: 'm1', title: 'Bring the tent', url: `/chat?c=${c.id}&m=m1` };
      // Opening the menu made the message the selection (the command bar offers it too).
      expect(actionContext.value.selection).toEqual([ref]);
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Add to list' }));
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(run.mock.calls[0]?.[0].selection).toEqual([ref]);
      // Ticked messages are the selection while select mode lasts.
      selectMode.value = { convId: c.id, ids: new Set(['m2']) };
      await waitFor(() => expect(actionContext.value.selection.map((r) => r.id)).toEqual(['m2']));
      selectMode.value = null;
      await waitFor(() => expect(actionContext.value.selection).toEqual([]));
    } finally {
      unregister();
    }
  });
});
