// Chat's actions: in the command bar, and for other sections (Meet's "Add to
// chat" runs chat.send-to with the meeting as the selection).
import type { ActionDef } from '@contracts/actions';
import { navigate, t } from '@shell';
import { chatApi } from './data/api';
import { isShareable } from './data/ref-kinds';
import { openChatSearch, openKeyBackup, openNewChat, openNewGroup, openSendToChat } from './ui/dialogs/host';

function openConversation(id: string | null): void {
  if (id) navigate(`/chat?c=${encodeURIComponent(id)}`);
}

export function chatActions(): ActionDef[] {
  return [
    {
      id: 'chat.send-to',
      label: 'chat.action.sendTo',
      icon: 'send',
      group: 'chat',
      when: (ctx) => ctx.selection.length > 0 && ctx.selection.every(isShareable),
      run: async (ctx) => {
        const sent = await openSendToChat(ctx.selection);
        return sent ? { message: t('chat.action.sentTo', { count: sent }) } : undefined;
      },
    },
    {
      id: 'chat.message-person',
      label: 'chat.action.messagePerson',
      icon: 'message',
      group: 'chat',
      when: (ctx) => ctx.selection.length === 1 && ctx.selection[0]?.kind === 'person',
      run: async (ctx) => {
        const person = ctx.selection[0];
        if (!person) return;
        const data = await chatApi.startDirect(person.id);
        openConversation(data.conversation.id);
      },
    },
    {
      id: 'chat.new',
      label: 'chat.action.new',
      icon: 'message',
      group: 'chat',
      when: (ctx) => ctx.selection.length === 0,
      run: async () => openConversation(await openNewChat()),
    },
    {
      id: 'chat.new-group',
      label: 'chat.action.newGroup',
      icon: 'users',
      group: 'chat',
      when: (ctx) => ctx.selection.length === 0,
      run: async () => openConversation(await openNewGroup()),
    },
    {
      id: 'chat.search',
      label: 'chat.action.search',
      icon: 'search',
      group: 'chat',
      when: (ctx) => ctx.selection.length === 0,
      run: async () => {
        const hit = await openChatSearch();
        if (hit) navigate(`/chat?c=${encodeURIComponent(hit.conversationId)}&m=${encodeURIComponent(hit.messageId)}`);
      },
    },
    {
      id: 'chat.key-backup',
      label: 'chat.action.keyBackup',
      icon: 'lock',
      group: 'chat',
      when: (ctx) => ctx.selection.length === 0,
      run: async () => {
        await openKeyBackup();
      },
    },
  ];
}
