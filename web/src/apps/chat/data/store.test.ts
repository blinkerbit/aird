// The shared chat store: pages, live frames, typing and presence.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conv, msg } from '../test-fixtures';
import { chatApi } from './api';
import {
  activeId,
  applyFrame,
  catchUp,
  collabTick,
  applyServerUnread,
  conversationName,
  conversations,
  loadList,
  loadOlder,
  MAX_MESSAGES,
  me,
  mergeMessages,
  noteRead,
  openThread,
  presence,
  refreshLatest,
  thread,
  typingNames,
} from './store';

vi.mock('./api', () => ({ chatApi: { messages: vi.fn(), conversations: vi.fn() } }));
vi.mock('@lib/legacy/chat/e2e', () => ({
  e2eSupported: () => false,
  isEnvelope: (value: unknown) => typeof value === 'object' && value !== null && 'ct' in value,
  initE2E: vi.fn(),
  decryptText: vi.fn(),
  ensureConversationKey: vi.fn(),
  requestKeyShare: vi.fn(),
}));

let seq = 0;
function fresh(): string {
  seq += 1;
  return `c${seq}`;
}

async function ready(id: string, messages = [msg('m1', id, 'ben')]): Promise<void> {
  vi.mocked(chatApi.messages).mockResolvedValueOnce({ messages, pins: [], receipts: [] });
  await openThread(id);
}

describe('chat store', () => {
  beforeEach(() => {
    me.value = 'ana';
  });

  afterEach(() => {
    activeId.value = '';
    conversations.value = [];
    vi.useRealTimers();
  });

  it('merges pages by id, oldest first, and keeps the newest 500', () => {
    const a = msg('m1', 'c', 'ben');
    const b = msg('m2', 'c', 'ben');
    const edited = { ...a, body: 'edited' };
    expect(mergeMessages([b, a], [edited]).list.map((m) => m.body)).toEqual(['edited', 'body m2']);
    const many = Array.from({ length: MAX_MESSAGES + 5 }, (_unused, i) => msg(`m${i}`, 'c', 'ben', { created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }));
    const merged = mergeMessages([], many);
    expect(merged.trimmed).toBe(true);
    expect(merged.list).toHaveLength(MAX_MESSAGES);
    expect(merged.list[0]?.id).toBe('m5');
  });

  it('loads the newest page, or says why it could not', async () => {
    const id = fresh();
    await ready(id);
    expect(thread(id).status.value).toBe('ready');
    expect(thread(id).messages.value.map((m) => m.id)).toEqual(['m1']);
    const broken = fresh();
    vi.mocked(chatApi.messages).mockRejectedValueOnce(new Error('offline'));
    await openThread(broken);
    expect(thread(broken).status.value).toBe('error');
    expect(thread(broken).error.value).toBe('offline');
  });

  it('catches up page by page after a long gap, from the newest message it has', async () => {
    const id = fresh();
    await ready(id, [msg('m01', id, 'ben')]);
    const at = (i: number): string => new Date(Date.UTC(2026, 11, 1, 11, 0, 0) + i * 1000).toISOString();
    const first = Array.from({ length: 100 }, (_unused, i) => msg(`n${String(i).padStart(3, '0')}`, id, 'ben', { created_at: at(i) }));
    const second = [101, 102, 103].map((i) => msg(`n${i}`, id, 'ben', { created_at: at(i) }));
    vi.mocked(chatApi.messages)
      .mockResolvedValueOnce({ messages: first, pins: [], receipts: [] })
      .mockResolvedValueOnce({ messages: second, pins: [], receipts: [] });
    await catchUp(id);
    expect(vi.mocked(chatApi.messages).mock.calls.slice(-2).map((call) => call[1])).toEqual([
      { after_id: 'm01', limit: 100 },
      { after_id: 'n099', limit: 100 },
    ]);
    expect(thread(id).messages.value).toHaveLength(104);
  });

  it('loads older pages before the oldest shown, also past the newest 500, until there are no more', async () => {
    const id = fresh();
    const at = (i: number): string => new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString();
    const page = (from: number, count: number) => Array.from({ length: count }, (_unused, k) => msg(`o${String(from + k).padStart(4, '0')}`, id, 'ben', { created_at: at(from + k) }));
    const t = thread(id);
    t.messages.value = page(1000, MAX_MESSAGES);
    t.hasOlder.value = true;
    t.status.value = 'ready';
    vi.mocked(chatApi.messages).mockResolvedValueOnce({ messages: page(950, 50), pins: [], receipts: [] });
    await loadOlder(id);
    expect(vi.mocked(chatApi.messages).mock.calls.slice(-1)[0]?.[1]).toEqual({ before_id: 'o1000', limit: 50 });
    expect(t.messages.value).toHaveLength(MAX_MESSAGES + 50);
    expect(t.messages.value[0]?.id).toBe('o0950');
    expect(t.hasOlder.value).toBe(true);
    vi.mocked(chatApi.messages).mockResolvedValueOnce({ messages: page(940, 10), pins: [], receipts: [] });
    await loadOlder(id);
    expect(t.messages.value).toHaveLength(MAX_MESSAGES + 60);
    expect(t.hasOlder.value).toBe(false);
    conversations.value = [conv(id)];
    applyFrame({ type: 'chat_message', conversation_id: id, message: msg('o9999', id, 'ben', { created_at: at(9999) }) });
    expect(t.messages.value).toHaveLength(MAX_MESSAGES + 61);
  });

  it("takes a group's new name and photo as they change", async () => {
    vi.useFakeTimers();
    const renamed = conv('g9', { kind: 'group', title: 'Q4 planning', avatar_url: '/api/chat/conversations/g9/avatar?v=2' });
    vi.mocked(chatApi.conversations).mockResolvedValue({ conversations: [renamed] });
    conversations.value = [conv('g9', { kind: 'group', title: 'Q3 planning' })];
    applyFrame({ type: 'chat_group', conversation_id: 'g9', title: 'Q4 planning', avatar_url: '/api/chat/conversations/g9/avatar?v=2' });
    expect(conversations.value[0]).toMatchObject({ title: 'Q4 planning', avatar_url: '/api/chat/conversations/g9/avatar?v=2' });
    await vi.advanceTimersByTimeAsync(500);
    expect(chatApi.conversations).toHaveBeenCalledTimes(1);
  });

  it('drops messages the server no longer has when it re-reads the newest page, and takes edits', async () => {
    const id = fresh();
    await ready(id, [msg('m01', id, 'ben'), msg('m02', id, 'ben'), msg('m03', id, 'ben')]);
    vi.mocked(chatApi.messages).mockResolvedValueOnce({ messages: [msg('m01', id, 'ben'), msg('m03', id, 'ben', { body: 'edited' })], pins: [], receipts: [] });
    await refreshLatest(id);
    expect(thread(id).messages.value.map((m) => [m.id, m.body])).toEqual([
      ['m01', 'body m01'],
      ['m03', 'edited'],
    ]);
  });

  it('adds a live message, moves the conversation up and counts it unread', async () => {
    const id = fresh();
    conversations.value = [conv('other'), conv(id)];
    await ready(id);
    thread(id).typing.value = new Map([['ben', Date.now() + 4000]]);
    applyFrame({ type: 'chat_message', conversation_id: id, message: msg('m2', id, 'ben', { body: 'hi' }) });
    expect(thread(id).messages.value.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(conversations.value[0]?.id).toBe(id);
    expect(conversations.value[0]?.unread).toBe(1);
    expect(conversations.value[0]?.last_preview).toBe('hi');
    expect(typingNames(thread(id))).toEqual([]);
    applyFrame({ type: 'chat_message', conversation_id: id, message: msg('m3', id, 'ana') });
    expect(conversations.value[0]?.unread).toBe(1);
    applyFrame({ type: 'chat_message', conversation_id: id, message: msg('m2', id, 'ben', { body: 'hi' }) });
    expect(conversations.value[0]?.unread).toBe(1);
  });

  it('keeps unseen counts when the list reloads, including a chat that is open', async () => {
    const id = fresh();
    activeId.value = id;
    vi.mocked(chatApi.conversations).mockResolvedValue({ conversations: [conv(id, { unread: 8 }), conv('other', { unread: 2 })] });
    await loadList();
    expect(conversations.value.find((c) => c.id === id)?.unread).toBe(8);
    expect(conversations.value.find((c) => c.id === 'other')?.unread).toBe(2);
  });

  it('counts a new message as unseen even while that chat is open', async () => {
    const id = fresh();
    conversations.value = [conv(id)];
    activeId.value = id;
    await ready(id);
    applyFrame({ type: 'chat_message', conversation_id: id, message: msg('m-viewed', id, 'ben') });
    expect(conversations.value[0]?.unread).toBe(1);
  });

  it('reloads the list once for a message in a conversation it has not seen', async () => {
    vi.useFakeTimers();
    vi.mocked(chatApi.conversations).mockResolvedValue({ conversations: [conv('new')] });
    applyFrame({ type: 'chat_message', conversation_id: 'new', message: msg('m1', 'new', 'ben') });
    applyFrame({ type: 'chat_request', conversation_id: 'new' });
    await vi.advanceTimersByTimeAsync(500);
    expect(chatApi.conversations).toHaveBeenCalledTimes(1);
    expect(conversations.value.map((c) => c.id)).toEqual(['new']);
  });

  it('applies deletions, reactions, receipts and pins', async () => {
    vi.useFakeTimers();
    vi.mocked(chatApi.conversations).mockResolvedValue({ conversations: [] });
    const id = fresh();
    await ready(id, [msg('m1', id, 'ben'), msg('m2', id, 'ana')]);
    applyFrame({ type: 'chat_reaction', conversation_id: id, message_id: 'm2', reactions: [{ emoji: '👍', username: 'ben' }] });
    expect(thread(id).messages.value[1]?.reactions).toEqual([{ emoji: '👍', username: 'ben' }]);
    applyFrame({ type: 'chat_delivered', conversation_id: id, username: 'ben', message_id: 'm2' });
    applyFrame({ type: 'chat_receipt', conversation_id: id, username: 'ben', last_read_id: 'm2', decrypted: true });
    expect(thread(id).receipts.value).toEqual([{ username: 'ben', last_read_id: 'm2', last_delivered_id: 'm2', last_read_at: null, decrypted: true }]);
    applyFrame({ type: 'chat_pin', conversation_id: id, pins: [{ message_id: 'm1' }] });
    expect(thread(id).pins.value).toEqual([{ message_id: 'm1' }]);
    applyFrame({ type: 'chat_unpin', conversation_id: id, pins: [] });
    expect(thread(id).pins.value).toEqual([]);
    applyFrame({ type: 'chat_message_deleted', conversation_id: id, message_id: 'm1' });
    expect(thread(id).messages.value.map((m) => m.id)).toEqual(['m2']);
  });

  it('shows the previous message in the list after the newest one is deleted', async () => {
    vi.useFakeTimers();
    const id = fresh();
    conversations.value = [conv(id, { last_preview: 'y', last_type: 'text' })];
    await ready(id, [
      msg('m1', id, 'ben', { body: 'older', created_at: '2026-01-01T00:00:00Z' }),
      msg('m2', id, 'ana', { body: 'y', created_at: '2026-01-01T00:01:00Z' }),
    ]);
    applyFrame({ type: 'chat_message_deleted', conversation_id: id, message_id: 'm2' });
    expect(conversations.value.find((c) => c.id === id)?.last_preview).toBe('older');
    applyFrame({ type: 'chat_message_deleted', conversation_id: id, message_id: 'm1' });
    expect(conversations.value.find((c) => c.id === id)?.last_preview).toBe('');
  });

  it('ignores a server count from before it heard of a read, then trusts it again', async () => {
    const id = fresh();
    conversations.value = [conv(id, { unread: 1 })];
    await ready(id, [msg('m1', id, 'ben', { created_at: '2026-01-01T00:00:00Z' })]);
    noteRead(id, 'm1');
    expect(applyServerUnread([{ id, count: 1 }])).toBe(0);
    expect(conversations.value[0]?.unread).toBe(0);
    applyFrame({ type: 'chat_message', conversation_id: id, message: msg('m2', id, 'ben', { created_at: '2026-02-01T00:00:00Z' }) });
    expect(applyServerUnread([{ id, count: 1 }])).toBe(1);
  });

  it('adds the badge up from the rows, after an open chat marked its messages seen', () => {
    const id = fresh();
    conversations.value = [conv(id, { unread: 0 })];
    const stop = conversations.subscribe((rows) => {
      if (rows[0]?.unread) conversations.value = rows.map((row) => ({ ...row, unread: 0 }));
    });
    expect(applyServerUnread([{ id, count: 1 }])).toBe(0);
    stop();
  });

  it('shows who is typing for four seconds, never me', async () => {
    const id = fresh();
    await ready(id);
    applyFrame({ type: 'chat_typing', conversation_id: id, username: 'ben' });
    applyFrame({ type: 'chat_typing', conversation_id: id, username: 'ana' });
    expect(typingNames(thread(id))).toEqual(['ben']);
    expect(typingNames(thread(id), Date.now() + 4500)).toEqual([]);
  });

  it('tracks presence and shared-item updates', () => {
    applyFrame({ type: 'chat_presence', username: 'ben', online: true });
    expect(presence.value.get('ben')).toBe(true);
    applyFrame({ type: 'chat_presence', username: 'ben', online: false });
    expect(presence.value.get('ben')).toBe(false);
    const before = collabTick.value;
    applyFrame({ type: 'collab_update', conversation_ids: [] });
    expect(collabTick.value).toBe(before + 1);
  });

  it('names conversations as the old page did', () => {
    expect(conversationName(conv('d'))).toBe('Ben');
    const group = conv('g', { kind: 'group', title: '', members: [{ username: 'ana' }, { username: 'ben', display_name: 'Ben' }, { username: 'cleo' }] });
    expect(conversationName(group)).toBe('Ben, cleo');
    expect(conversationName({ ...group, title: 'Team' })).toBe('Team');
  });
});
