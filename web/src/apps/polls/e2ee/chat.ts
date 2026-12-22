// Polls and end-to-end chats. A group's name is sealed in its chat's space
// (`chat:<id>`, field `title`): it is shown opened, or "A group", never as
// stored. A poll added to an end-to-end chat goes in as a sealed card: a
// version 2 message (docs/build-notes/e2ee-built-D.md) whose payload is
// {text:'', mentions:[], card:{kind:'poll', id, title}}, signed by this device
// and posted through chat's cards route, with a sealed push for its
// notification. (The same steps as apps/lists/e2ee/chat.ts: sections don't
// share code.)
import { getEngine } from '@engine';
import { t, useMe } from '@shell';
import { keysOn, looksSealed, LOCKED, shown } from './sealed';

export const chatSpace = (conversationId: string) => `chat:${conversationId}`;
const CHAT_TITLE_FIELD = 'title';
const MSG_FIELD = 'msg';

/** A chat's name to show: opened when it is sealed ("A group" while it opens or when it can't). */
export function chatName(conversationId: string, title: string, sealedTitle = ''): string {
  const sealed = sealedTitle || (looksSealed(title) ? title : '');
  if (!sealed) return title;
  const opened = shown(chatSpace(conversationId), CHAT_TITLE_FIELD, sealed);
  return opened && opened !== LOCKED ? opened : t('polls.e2ee.aGroup');
}

function split(sealed: string): { e: number; iv: string; ct: string } {
  const [, e, iv, ct] = sealed.split('.');
  return { e: Number(e), iv: iv ?? '', ct: ct ?? '' };
}

/** Post the poll's card into an end-to-end chat, sealed and signed (false when this device has no keys). */
export async function postSealedCard(conversationId: string, card: { readonly id: string; readonly title: string }, words: { readonly title: string; readonly body: string }): Promise<boolean> {
  const lib = await keysOn();
  if (!lib) return false;
  const space = chatSpace(conversationId);
  const handle = lib.space(space);
  const sealed = await handle.sealJSON(MSG_FIELD, { text: '', mentions: [], card: { kind: 'poll', id: card.id, title: card.title } });
  const { e, iv, ct } = split(sealed);
  const { dev, sig } = lib.signMessage({ space, e, iv, ct });
  const push = await handle.sealPush({ title: words.title, body: words.body, url: `/chat?c=${encodeURIComponent(conversationId)}` });
  await getEngine().http.post(`/api/chat/conversations/${encodeURIComponent(conversationId)}/cards`, { kind: 'poll', id: card.id, e2e: { v: 2, e, iv, ct, dev, sig }, push });
  return true;
}

/**
 * A poll just made in an end-to-end chat (chat's quick poll, through the
 * hidden action polls.chat-card): its card goes in sealed with its question
 * and the words ChatShare's push uses, before chat links it. False when this
 * device has no keys (chat's link then posts the card, without words).
 */
export function postChatCard(conversationId: string, pollId: string, question: string): Promise<boolean> {
  const me = useMe();
  const who = me?.user.displayName || me?.user.username || '';
  return postSealedCard(conversationId, { id: pollId, title: question }, { title: who, body: t('polls.chat.pushBody', { question }) });
}

/** The poll was shared into (or taken off) a chat: its key space follows who may open it. */
export async function syncPollSpace(pollId: string): Promise<void> {
  await getEngine().http.post('/api/next/polls/e2ee/sync', { ids: [pollId] });
}
