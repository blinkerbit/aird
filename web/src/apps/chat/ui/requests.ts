// Answering a chat request (list menu, thread banner), and leaving a
// conversation's screen once it is gone.
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { chatApi } from '../data/api';
import { activeId, dockId, loadList, openThread, patchConversation, removeConversation, viewedIds } from '../data/store';
import type { Conversation } from '../data/types';

/** A conversation is gone for me: drop it and leave its screen (page or dock). */
export function forgetConversation(id: string): void {
  removeConversation(id);
  if (dockId.peek() === id) dockId.value = '';
  if (activeId.peek() === id) navigate('/chat');
}

export async function answerRequest(c: Conversation, action: 'accept' | 'decline'): Promise<void> {
  const data = await chatApi.answerRequest(c.id, action);
  if (action === 'decline') {
    forgetConversation(c.id);
    toast({ message: t('chat.list.declined'), tone: 'info' });
    return;
  }
  patchConversation(c.id, data.conversation ? { ...data.conversation } : { request: null });
  void loadList();
  if (viewedIds().includes(c.id)) void openThread(c.id);
}
