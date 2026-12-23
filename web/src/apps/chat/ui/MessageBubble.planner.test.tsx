// Chat bubbles with the Planner on (flag 'planner'): a list card's progress
// ring, a poll card's Vote (Polls' hidden polls.vote, or its page), a list
// line's card ticking the task in place (and going back when refused) for
// people who may change it, read-only for everyone else, following the
// line's state from the chat's refs (done elsewhere, removed), and "Add as
// task" in a message's menu (planner.add-task). With the Planner off none of
// it shows.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerActions } from '@actions';
import type { ActionContext } from '@contracts/actions';
import { DialogHost } from '@kit/dialog';
import { toasts } from '@kit/toast';
import type { CallState } from '@lib/legacy/chat/calls';
import { changeTask, rememberZone } from '@shell/parts/planner';
import type { TaskItem } from '@lib/planner/types';
import { navigate } from '@shell';
import { conv, msg } from '../test-fixtures';
import { chatApi } from '../data/api';
import { loadRefs } from '../data/refs';
import { setDecryptUser } from '../data/decrypt';
import { conversations, me } from '../data/store';
import type { Conversation, Message } from '../data/types';
import { selectMode } from './MessageList';
import { Thread } from './Thread';

const flags = vi.hoisted((): Record<string, boolean> => ({ planner: true }));
/** What the chat's refs say of its line cards now (the server's `lines`). */
const lines = vi.hoisted(() => ({ now: [] as Record<string, unknown>[] }));

vi.mock('@lib/legacy/chat/socket', () => ({
  chatSocket: () => ({
    present: true,
    isOpen: () => true,
    send: () => true,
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
    refs: vi.fn(() => Promise.resolve({ refs: [], lines: lines.now })),
    conversations: vi.fn(() => Promise.resolve({ conversations: [] })),
  },
  fileUrl: (c: string, m: string, i: number) => `/api/chat/conversations/${c}/messages/${m}/file?i=${i}`,
  attachmentName: (a: { original_name?: string }) => a.original_name ?? 'file',
  avatarUrl: (u: string) => `/api/avatar/${u}`,
  uploadAttachments: vi.fn(),
}));
vi.mock('@shell/parts/planner', () => ({ changeTask: vi.fn(), rememberZone: vi.fn(() => Promise.resolve()) }));
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  navigate: vi.fn(),
  useMe: () => ({ user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: { chat: true }, flags: { ...flags } }),
}));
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

function messageRow(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-msg-id="${id}"]`);
  if (!found) throw new Error(`no message ${id}`);
  return found;
}

function show(messages: Message[], patch: Partial<Conversation> = {}): Conversation {
  seq += 1;
  const c = conv(`pl${seq}`, patch);
  conversations.value = [c];
  vi.mocked(chatApi.messages).mockResolvedValue({ messages: messages.map((m) => ({ ...m, conversation_id: c.id })), pins: [], receipts: [] });
  render(
    <>
      <Thread id={c.id} jumpTo="" call={IDLE} />
      <DialogHost />
    </>,
  );
  return c;
}

const lineCard = (done: boolean) => msg('m1', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'line', id: 'abcdefghijklmnop', title: 'Buy milk', snapshot: { done } } } });
const messages = () => toasts.value.map((item) => item.message);

describe('chat cards with the Planner', () => {
  beforeEach(() => {
    flags['planner'] = true;
    me.value = 'ana';
    setDecryptUser('ana');
    toasts.value = [];
    vi.mocked(navigate).mockClear();
    vi.mocked(changeTask).mockReset();
    lines.now = [{ id: 'abcdefghijklmnop', done: false, task: true, canChange: true }];
  });
  afterEach(() => {
    selectMode.value = null;
  });

  it("rings a list card with how far it is done, and votes on a poll card in Polls' dialog", async () => {
    const run = vi.fn((_ctx: ActionContext) => Promise.resolve());
    show([
      msg('m1', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'list', id: 'l1', title: 'Groceries', snapshot: { done: 2, total: 5 } } } }),
      msg('m2', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'poll', id: 'p1', title: 'Lunch', snapshot: { total_votes: 3 } } } }),
    ]);
    expect(await screen.findByText('2/5 done')).toBeTruthy();
    expect(messageRow('m1').querySelector('svg[data-share="40"]')).toBeTruthy();
    // Without Polls' action here: the poll's page.
    fireEvent.click(within(messageRow('m2')).getByRole('button', { name: 'Vote on Lunch' }));
    await waitFor(() => expect(navigate).toHaveBeenLastCalledWith('/polls#p1'));
    const unregister = registerActions([{ id: 'polls.vote', label: 'polls.vote.title', when: () => false, run }]);
    try {
      fireEvent.click(within(messageRow('m2')).getByRole('button', { name: 'Vote on Lunch' }));
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(run.mock.calls[0]?.[0].selection).toEqual([{ kind: 'polls.poll', id: 'p1', title: 'Lunch' }]);
    } finally {
      unregister();
    }
  });

  it("ticks a list line's card in place", async () => {
    vi.mocked(changeTask).mockImplementation((_id, change) => Promise.resolve({ id: 'abcdefghijklmnop', done: change.done === true } as TaskItem));
    show([lineCard(false)]);
    const tick = await screen.findByRole('checkbox', { name: 'Mark Buy milk done' });
    expect(tick.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(tick);
    // Shown at once.
    expect(screen.getByRole('checkbox', { name: 'Mark Buy milk not done' }).getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(messages()).toContain('Task done.'));
    expect(changeTask).toHaveBeenCalledWith('abcdefghijklmnop', { done: true });
    fireEvent.click(within(messageRow('m1')).getByRole('button', { name: 'Open task' }));
    expect(navigate).toHaveBeenLastCalledWith('/lists?note=abcdefghijklmnop');
  });

  it('puts the tick back when the server refuses', async () => {
    vi.mocked(changeTask).mockRejectedValue(new Error('no'));
    lines.now = [{ id: 'abcdefghijklmnop', done: true, task: true, canChange: true }];
    show([lineCard(true)]);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark Buy milk not done' }));
    await waitFor(() => expect(messages()).toContain("Couldn't change the task. Try again."));
    expect(screen.getByRole('checkbox', { name: 'Mark Buy milk not done' }).getAttribute('aria-checked')).toBe('true');
  });

  it("shows the line's state to people who can't change it, with no tick", async () => {
    lines.now = [{ id: 'abcdefghijklmnop', done: false, task: true, canChange: false }];
    show([lineCard(false)]);
    expect(await screen.findByText('View only')).toBeTruthy();
    expect(within(messageRow('m1')).getByRole('img', { name: 'Not done' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Buy milk/ })).toBeNull();
    fireEvent.click(within(messageRow('m1')).getByRole('button', { name: 'Open task' }));
    expect(navigate).toHaveBeenLastCalledWith('/lists?note=abcdefghijklmnop');
  });

  it('follows the line as it changes, and says when it was removed', async () => {
    const c = show([lineCard(false)]);
    const tick = await screen.findByRole('checkbox', { name: 'Mark Buy milk done' });
    expect(tick.getAttribute('aria-checked')).toBe('false');
    // Ticked elsewhere: the refs load again (a list change), and the card follows.
    lines.now = [{ id: 'abcdefghijklmnop', done: true, task: true, canChange: true }];
    await loadRefs(c.id);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Mark Buy milk not done' }).getAttribute('aria-checked')).toBe('true'));
    lines.now = [{ id: 'abcdefghijklmnop', gone: true }];
    await loadRefs(c.id);
    expect(await screen.findByText('This task was removed.')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Buy milk/ })).toBeNull();
    expect(within(messageRow('m1')).queryByRole('button', { name: 'Open task' })).toBeNull();
  });

  it('after my tick, follows a change made elsewhere back to how it was before', async () => {
    vi.mocked(changeTask).mockImplementation((_id, change) => Promise.resolve({ id: 'abcdefghijklmnop', done: change.done === true } as TaskItem));
    const c = show([lineCard(false)]);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark Buy milk done' }));
    await waitFor(() => expect(messages()).toContain('Task done.'));
    // The refs load again after the tick: done.
    lines.now = [{ id: 'abcdefghijklmnop', done: true, task: true, canChange: true }];
    await loadRefs(c.id);
    expect(screen.getByRole('checkbox', { name: 'Mark Buy milk not done' }).getAttribute('aria-checked')).toBe('true');
    // Un-ticked in the list: the card follows (it used to show my old tick again).
    lines.now = [{ id: 'abcdefghijklmnop', done: false, task: true, canChange: true }];
    await loadRefs(c.id);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Mark Buy milk done' }).getAttribute('aria-checked')).toBe('false'));
  });

  it('says where a repeating task went, after saving the zone it rolls in', async () => {
    vi.mocked(rememberZone).mockClear();
    vi.mocked(changeTask).mockResolvedValue({ id: 'abcdefghijklmnop', done: false, repeat: 'FREQ=WEEKLY;BYDAY=MO', dueAt: '2027-01-04T03:30:00.000Z', dueDate: null } as unknown as TaskItem);
    show([lineCard(false)]);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Mark Buy milk done' }));
    await waitFor(() => expect(messages().some((text) => text.startsWith('Task done. It repeats: next ') && text.includes('Jan'))).toBe(true));
    expect(messages()).not.toContain('Task open again.');
    // The zone is saved first, so the server rolls it on this person's calendar.
    expect(vi.mocked(rememberZone).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(changeTask).mock.invocationCallOrder[0] ?? 0);
    // Open again on its next date.
    expect(screen.getByRole('checkbox', { name: 'Mark Buy milk done' }).getAttribute('aria-checked')).toBe('false');
  });

  it("hides Open from someone who can't open the list", async () => {
    lines.now = [{ id: 'abcdefghijklmnop', done: false, task: true, canChange: false, canOpen: false }];
    show([lineCard(false)]);
    expect(await screen.findByText('View only')).toBeTruthy();
    expect(within(messageRow('m1')).queryByRole('button', { name: 'Open task' })).toBeNull();
  });

  it("names a card of an end-to-end list's line only as a task when no words came", async () => {
    lines.now = [{ id: 'abcdefghijklmnop', done: false, task: true, canChange: false }];
    show([msg('m1', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'line', id: 'abcdefghijklmnop', title: '', snapshot: { done: false } } } })]);
    expect(await screen.findByText('A task')).toBeTruthy();
  });

  it("adds a message as a task from the message's menu", async () => {
    const run = vi.fn((_ctx: ActionContext) => Promise.resolve());
    const c = show([msg('m1', '', 'ben', { body: 'Bring the tent' })]);
    await screen.findByText('Bring the tent');
    const unregister = registerActions([{ id: 'planner.add-task', label: 'planner.add', when: () => false, run }]);
    try {
      fireEvent.click(within(messageRow('m1')).getByRole('button', { name: 'More actions' }));
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Add as task' }));
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      expect(run.mock.calls[0]?.[0].selection).toEqual([{ kind: 'chat.message', id: 'm1', title: 'Bring the tent', url: `/chat?c=${c.id}&m=m1` }]);
    } finally {
      unregister();
    }
  });

  it('shows none of it with the Planner off', async () => {
    flags['planner'] = false;
    show([lineCard(false), msg('m2', '', 'ben', { msg_type: 'card', body: '', metadata: { card: { kind: 'poll', id: 'p1', title: 'Lunch', snapshot: { total_votes: 3 } } } }), msg('m3', '', 'ben', { body: 'hello' })]);
    expect(await screen.findByText('3 vote(s)')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Buy milk/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Vote on Lunch' })).toBeNull();
    fireEvent.click(within(messageRow('m3')).getByRole('button', { name: 'More actions' }));
    expect(await screen.findByRole('menuitem', { name: 'Reply' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Add as task' })).toBeNull();
  });
});
