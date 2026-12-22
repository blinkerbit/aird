// The chats a poll is shared in, as the poll shows them: "Family group chat",
// "Chat with Cy", or "A chat you're not in". Whether a group carries the
// access is changed on the poll's chip in that chat.
import { Chip } from '@kit/chip';
import { t } from '@shell';
import type { PollChat } from '../data/model';
import { chatName } from '../e2ee/chat';

export function chatLabel(chat: PollChat): string {
  if (!chat.mine) return t('polls.chats.notIn');
  if (chat.sealedTitle) {
    // An end-to-end group: its name opened, or "A group chat" until it does.
    const opened = chatName(chat.conversationId, chat.title, chat.sealedTitle);
    return opened === t('polls.e2ee.aGroup') ? t('polls.chats.sealedGroup') : t('polls.chats.group', { name: opened });
  }
  const name = chat.title || t('polls.chat.untitled');
  return chat.kind === 'group' ? t('polls.chats.group', { name }) : t('polls.chats.dm', { name });
}

export function chatNames(chats: readonly PollChat[]): string {
  return chats.map(chatLabel).join(', ');
}

/** Who a chat lets in, in the words its card in the chat uses. */
function chatWho(chat: PollChat): string {
  return chat.kind === 'group' && chat.follow ? t('polls.chats.live') : t('polls.chats.now');
}

/** One chip per chat, its tooltip saying who the chat lets in. */
export function ChatChips({ chats }: Readonly<{ chats: readonly PollChat[] }>) {
  return (
    <>
      {chats.map((chat) => (
        <Chip key={chat.conversationId} size="sm" icon={chat.follow ? 'users' : 'message'} label={chatLabel(chat)} title={chatWho(chat)} />
      ))}
    </>
  );
}
