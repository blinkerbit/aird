// chat.blink-reply: Blinks' reply box sends its text to the direct chat with
// the poster (made if there is none), as a plain message.
import { describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import { chatActions } from './actions';
import { chatApi } from './data/api';
import { sendText } from './data/send';
import { upsertConversation } from './data/store';

vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), navigate: vi.fn() }));
vi.mock('./data/api', () => ({ chatApi: { startDirect: vi.fn(() => Promise.resolve({ conversation: { id: 'd7', kind: 'dm', members: [] } })) } }));
vi.mock('./data/send', () => ({ sendText: vi.fn(() => Promise.resolve()) }));
vi.mock('./data/store', async (original) => ({ ...(await original<Record<string, unknown>>()), upsertConversation: vi.fn(), reloadListSoon: vi.fn() }));
vi.mock('./ui/dialogs/host', () => ({ openSendToChat: vi.fn(), openChatSearch: vi.fn(), openKeyBackup: vi.fn(), openNewChat: vi.fn(), openNewGroup: vi.fn() }));

const ctx = (selection: ActionContext['selection']): ActionContext => ({ selection, section: 'blinks', route: '/blinks' });
const reply = chatActions().find((def) => def.id === 'chat.blink-reply')!;

describe('replying to a blink', () => {
  it('applies only to a reply from the blink viewer', () => {
    expect(reply.when(ctx([{ kind: 'person', id: 'ben', title: 'Replied to your blink: hi', url: '/blinks?reply=B1' }]))).toBe(true);
    expect(reply.when(ctx([{ kind: 'person', id: 'ben', title: 'hi' }]))).toBe(false);
    expect(reply.when(ctx([{ kind: 'person', id: 'ben', title: '  ', url: '/blinks?reply=B1' }]))).toBe(false);
    expect(reply.when(ctx([{ kind: 'person', id: 'ben', url: '/blinks?open=1' }]))).toBe(false);
    expect(reply.when(ctx([]))).toBe(false);
  });

  it('sends the text to the direct chat, escaping what reads like a tag', async () => {
    await reply.run(ctx([{ kind: 'person', id: 'ben', title: 'Replied to your blink: nice', url: '/blinks?reply=B1' }]));
    expect(chatApi.startDirect).toHaveBeenCalledWith('ben');
    expect(upsertConversation).toHaveBeenCalledWith({ id: 'd7', kind: 'dm', members: [] });
    expect(sendText).toHaveBeenCalledWith('d7', { body: 'Replied to your blink: nice' });
    await reply.run(ctx([{ kind: 'person', id: 'ben', title: 'Replied to your blink: use <b>bold</b>', url: '/blinks?reply=B1' }]));
    expect(sendText).toHaveBeenLastCalledWith('d7', { body: 'Replied to your blink: use &lt;b&gt;bold&lt;/b&gt;' });
  });
});
