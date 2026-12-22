// Other sections' actions for one chat message, in its menu: "Add to list"
// (Lists' `lists.addTo`) for now. While a message's menu is open, or while
// messages are ticked, they are the action context's selection, so the command
// bar offers the same. There is no reference kind for a chat message: the line
// "Add to list" makes carries the message's words and its link.
import { actionContext, actionsFor, ensureAction, getAction, runAction, setSelection } from '@actions';
import type { ActionContext } from '@contracts/actions';
import type { EntityRef } from '@contracts/wire.generated';
import type { MenuEntry } from '@kit/menu';
import { t } from '@shell';
import { textOf } from '../data/decrypt';
import { bodyText } from '../data/format';
import type { Conversation, Message } from '../data/types';

/** The registered actions a message's menu shows when they apply. */
export const MESSAGE_ACTIONS = ['lists.addTo'] as const;

const TITLE_MAX = 200;

/** A message's link: opens the chat at it. */
export function messageUrl(convId: string, messageId: string): string {
  return `/chat?c=${encodeURIComponent(convId)}&m=${encodeURIComponent(messageId)}`;
}

/** A message as the actions' selection: its id, a short text of it, and its link. */
export function messageRef(c: Conversation, m: Message): EntityRef {
  const words = bodyText(textOf(m).body).replace(/\s+/g, ' ').trim();
  const file = m.metadata?.attachments?.[0]?.original_name ?? '';
  const title = (words || file || t('chat.msg.message')).slice(0, TITLE_MAX);
  return { kind: 'chat.message', id: m.id, title, url: messageUrl(c.id, m.id) };
}

/** Make these messages the selection (the command bar's, too). */
export function selectMessages(c: Conversation, messages: readonly Message[]): void {
  setSelection(messages.map((m) => messageRef(c, m)));
}

/** Clear the selection if it is this chat's messages (leaving the chat, or select mode). */
export function forgetSelectedMessages(convId: string): void {
  const prefix = `/chat?c=${encodeURIComponent(convId)}&`;
  const current = actionContext.peek().selection;
  if (current.length && current.every((ref) => ref.kind === 'chat.message' && (ref.url ?? '').startsWith(prefix))) setSelection([]);
}

/** Load the sections' actions the menu offers (each only when the person may use that section). */
export function loadMessageActions(): void {
  for (const id of MESSAGE_ACTIONS) void ensureAction(id);
}

/** The menu entries for the actions that apply to this one message. */
export function messageActionEntries(c: Conversation, m: Message): MenuEntry[] {
  const selection = [messageRef(c, m)];
  // peek(): every bubble builds its menu, and opening one changes the selection.
  const ctx: ActionContext = { ...actionContext.peek(), selection };
  const applying = actionsFor(ctx);
  const entries: MenuEntry[] = [];
  for (const id of MESSAGE_ACTIONS) {
    const def = getAction(id);
    if (!def || !applying.includes(def)) continue;
    entries.push({
      id: `action-${id}`,
      label: t(def.label),
      icon: def.icon ?? 'list-checks',
      run: () => {
        setSelection(selection);
        void runAction(def, ctx);
      },
    });
  }
  return entries;
}
