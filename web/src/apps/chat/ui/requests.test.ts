// Answering a chat request, and leaving the screen of a conversation that is gone.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toasts } from '@kit/toast';
import { navigate } from '@shell';
import { conv } from '../test-fixtures';
import { chatApi } from '../data/api';
import { activeId, conversations, dockId } from '../data/store';
import { answerRequest, forgetConversation } from './requests';

vi.mock('../data/api', () => ({ chatApi: { answerRequest: vi.fn(), conversations: vi.fn(), messages: vi.fn() } }));
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), navigate: vi.fn() }));

describe('chat requests', () => {
  afterEach(() => {
    conversations.value = [];
    activeId.value = '';
    dockId.value = '';
    toasts.value = [];
  });

  it('declines: the chat goes from the list and its screen, and says so', async () => {
    const c = conv('r1', { request: 'incoming' });
    conversations.value = [c, conv('r2')];
    activeId.value = 'r1';
    vi.mocked(chatApi.answerRequest).mockResolvedValue({ ok: true });
    await answerRequest(c, 'decline');
    expect(chatApi.answerRequest).toHaveBeenCalledWith('r1', 'decline');
    expect(conversations.value.map((x) => x.id)).toEqual(['r2']);
    expect(navigate).toHaveBeenCalledWith('/chat');
    expect(toasts.value.map((x) => x.message)).toEqual(['Request declined']);
  });

  it('closes the dock on a conversation that is gone, and leaves the page alone', () => {
    conversations.value = [conv('r3')];
    dockId.value = 'r3';
    forgetConversation('r3');
    expect(dockId.value).toBe('');
    expect(navigate).not.toHaveBeenCalled();
  });
});
