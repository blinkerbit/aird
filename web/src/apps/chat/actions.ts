// Chat's actions: in the command bar, and for other sections (Meet's "Add to
// chat" runs chat.send-to with the meeting as the selection).
import type { ActionDef } from '@contracts/actions';
import { navigate, t } from '@shell';
import type { EntityRef } from '@contracts/wire.generated';
import { chatApi } from './data/api';
import { isFormatted } from './data/format';
import { isShareable } from './data/ref-kinds';
import { sendText } from './data/send';
import { reloadListSoon, upsertConversation } from './data/store';
import { escapeHtml } from './ui/composer/wire';
import { openChatSearch, openKeyBackup, openNewChat, openNewGroup, openSendToChat } from './ui/dialogs/host';
import { oldChatKeyReplaced } from './e2ee/state';

function openConversation(id: string | null): void {
  if (id) navigate(`/chat?c=${encodeURIComponent(id)}`);
}

/** Blinks' viewer: a reply to someone's blink, as { kind: 'person', id, title: text, url: '/blinks?reply=<id>' }. */
const isBlinkReply = (ref: EntityRef | undefined) => ref?.kind === 'person' && !!ref.id && !!ref.title?.trim() && (ref.url ?? '').startsWith('/blinks?reply=');

/** Plain text as a wire body: text that reads like a tag goes escaped, as the composer does it. */
function plainBody(text: string): string {
  return isFormatted(text) ? escapeHtml(text).replace(/\n/g, '<br>') : text;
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
      // Blinks' reply box and quick reactions: the text goes to the direct chat with the poster.
      id: 'chat.blink-reply',
      label: 'chat.action.blinkReply',
      icon: 'reply',
      group: 'chat',
      when: (ctx) => ctx.selection.length === 1 && isBlinkReply(ctx.selection[0]),
      run: async (ctx) => {
        const person = ctx.selection[0];
        const text = person?.title?.trim();
        if (!person || !text) return;
        const { conversation } = await chatApi.startDirect(person.id);
        upsertConversation(conversation);
        reloadListSoon(0);
        await sendText(conversation.id, { body: plainBody(text) });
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
      // Not once end-to-end encryption is on here: the recovery kit replaces the old key file.
      when: (ctx) => ctx.selection.length === 0 && !oldChatKeyReplaced(),
      run: async () => {
        await openKeyBackup();
      },
    },
  ];
}
