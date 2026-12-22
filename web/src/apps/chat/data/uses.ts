// What a chat message refers to, for "Linked from" and for whom it mentions.
// Bodies are end-to-end encrypted, so the browser tells the server:
//
// * after a send, an edit or a delete, the message's references
//   (POST /api/refs/uses, place { kind: 'chat.conversation', id, message });
//   the server keeps only those the writer may open, and a share of your own
//   email, event or file that nothing in the chat refers to any more goes;
// * with each send and edit, whom it mentions (the `mentions` list): usernames
//   as before, `@@<group>` for each group and `@everyone`; the server works
//   out who that is (aird/plugins/chat/mentions.py).
//
// Code is never read for either (refText keeps it as `code`).
import type { RefToken } from '@contracts/refs';
import { mentionsIn } from '@lib/legacy/chat/e2e';
import { setUses } from '@lib/refs/api';
import { findTokens, refKey, uniqueTokens } from '@lib/refs/parse';
import { refText } from './format';
import { conversation, onLocalSettled } from './store';

export const CHAT_PLACE = 'chat.conversation';
export const EVERYONE = 'everyone';
const MAX_MENTIONS = 50;

/** The references in a body, once each, in order (code left out). */
export function messageRefs(body: string): RefToken[] {
  return uniqueTokens(findTokens(refText(body)).map(({ kind, name }) => ({ kind, name })));
}

/**
 * Whom a body mentions, for the server: members' usernames (as old apps send
 * them), `@@<group>` per group and `@everyone` (group chats only). Code doesn't count.
 */
export function mentionList(body: string, members: readonly string[], group: boolean): string[] {
  const text = refText(body);
  const outsideCode = text.replace(/`[^`\n]+`/g, ' ');
  const out = [...mentionsIn(outsideCode, members)];
  for (const token of findTokens(text)) {
    if (token.kind === 'person' && token.name === EVERYONE) {
      if (group) out.push('@everyone');
    } else if (token.kind === 'person') {
      const member = members.find((name) => name.toLowerCase() === token.name.toLowerCase());
      if (member) out.push(member);
    } else if (token.kind === 'group') {
      out.push(`@@${token.name}`);
    }
  }
  return [...new Set(out)].slice(0, MAX_MENTIONS);
}

/** What was last reported per message, so the same set isn't sent twice. */
const reported = new Map<string, string>();

/** Tests: forget what was reported. */
export function forgetReported(): void {
  reported.clear();
}

/**
 * Tell the server a message's references. A new message with none sends
 * nothing; an edit (`changed`) always does, as the old text may have had some.
 */
export function reportUses(convId: string, messageId: string, body: string, changed = false): Promise<void> {
  if (!convId || !messageId) return Promise.resolve();
  const tokens = messageRefs(body);
  const key = tokens.map(refKey).join(' ');
  const before = reported.get(messageId);
  if (before === key && !changed) return Promise.resolve();
  reported.set(messageId, key);
  if (before === undefined && !tokens.length && !changed) return Promise.resolve();
  const title = conversation(convId)?.title ?? '';
  return setUses({ kind: CHAT_PLACE, id: convId, message: messageId, ...(title ? { title } : {}) }, tokens).catch(() => {
    // Not reported (offline, or the server said no): the next edit tries again.
    reported.delete(messageId);
  });
}

/** A deleted message refers to nothing (the server also drops them itself). */
export function reportDeleted(convId: string, messageId: string): Promise<void> {
  if (!convId || !messageId) return Promise.resolve();
  const had = reported.get(messageId);
  reported.delete(messageId);
  if (had === '') return Promise.resolve();
  return setUses({ kind: CHAT_PLACE, id: convId, message: messageId }, []).catch(() => undefined);
}

// A send that went over the socket learns its id from the echo.
onLocalSettled((local, message) => {
  // A GIF's "body" is its title, not words of the writer's.
  if (message.conversation_id && local.body && local.kind !== 'gif') void reportUses(message.conversation_id, message.id, local.body);
});
