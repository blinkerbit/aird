// The shared chat store: pages, live frames, typing and presence.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conv, msg } from '../test-fixtures';
import { chatApi } from './api';
import {
  activeId,
  applyFrame,
  collabTick,
  conversationName,
  conversations,
  MAX_MESSAGES,
  me,
  mergeMessages,
  openThread,
  presence,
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
  });

  it("doesn't count what I'm looking at as unread", async () => {
    const id = fresh();
    conversations.value = [conv(id)];
    activeId.value = id;
    await ready(id);
    applyFrame({ type: 'chat_message', conversation_id: id, message: msg('m2', id, 'ben') });
    expect(conversations.value[0]?.unread).toBe(0);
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
