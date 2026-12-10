// Chat's actions for the command bar and other sections.
import { describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import { navigate } from '@shell';
import { chatActions } from './actions';
import { chatApi } from './data/api';
import { openSendToChat } from './ui/dialogs/host';

vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), navigate: vi.fn() }));
vi.mock('./data/api', () => ({ chatApi: { startDirect: vi.fn(() => Promise.resolve({ conversation: { id: 'd1' } })) } }));
vi.mock('./ui/dialogs/host', () => ({
  openSendToChat: vi.fn(() => Promise.resolve(2)),
  openChatSearch: vi.fn(),
  openKeyBackup: vi.fn(),
  openNewChat: vi.fn(),
  openNewGroup: vi.fn(),
}));

function ctx(selection: ActionContext['selection']): ActionContext {
  return { selection, section: 'meet', route: '/meet' };
}

function action(id: string) {
  const found = chatActions().find((a) => a.id === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
}

describe('chat actions', () => {
  it('offers "Send to chat" only for meetings, polls and lists', async () => {
    const sendTo = action('chat.send-to');
    const meeting = { kind: 'meet.room', id: 'm1', title: 'Standup' } as const;
    expect(sendTo.when(ctx([meeting]))).toBe(true);
    expect(sendTo.when(ctx([]))).toBe(false);
    expect(sendTo.when(ctx([meeting, { kind: 'person', id: 'ben' }]))).toBe(false);
    await expect(sendTo.run(ctx([meeting]))).resolves.toEqual({ message: 'Sent to 2 chat(s)' });
    expect(openSendToChat).toHaveBeenCalledWith([meeting]);
  });

  it('messages a person in a direct chat', async () => {
    const direct = action('chat.message-person');
    expect(direct.when(ctx([{ kind: 'person', id: 'ben' }]))).toBe(true);
    await direct.run(ctx([{ kind: 'person', id: 'ben' }]));
    expect(chatApi.startDirect).toHaveBeenCalledWith('ben');
    expect(navigate).toHaveBeenCalledWith('/chat?c=d1');
  });
});
