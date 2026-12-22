// Command-bar entries and shortcuts for Lists, and "Add to list" for an email
// or a chat message (any section that shows registered actions for its
// selection offers it: the command bar does).
import type { ActionContext, ActionDef } from '@contracts/actions';
import { navigate } from '@shell';

const here = (ctx: ActionContext) => ctx.section === 'lists';

/** What "Add to list" takes: one email or one chat message. */
export const ADDABLE: readonly string[] = ['mail.email', 'chat.message'];

export function canAddToList(ctx: ActionContext): boolean {
  const [only, ...rest] = ctx.selection;
  return only !== undefined && rest.length === 0 && ADDABLE.includes(only.kind) && only.id !== '';
}

const actions: readonly ActionDef[] = [
  // The screen opens the new-list dialog for ?new=1 (and drops it from the address).
  { id: 'lists.new', label: 'lists.new.title', icon: 'plus', shortcut: 'c', group: 'lists', when: here, run: () => Promise.resolve(navigate('/lists?new=1')) },
  { id: 'lists.open', label: 'lists.open', icon: 'list-checks', group: 'lists', when: () => true, run: () => Promise.resolve(navigate('/lists')) },
  {
    id: 'lists.addTo',
    label: 'lists.addTo.label',
    icon: 'list-checks',
    group: 'lists',
    when: canAddToList,
    run: async (ctx) => {
      const ref = ctx.selection[0];
      if (!ref) return;
      const { addToList } = await import('./ui/AddToList');
      await addToList(ref);
    },
  },
  // Never shown: chat runs it right after linking a list it made in an
  // end-to-end chat, so the list is sealed now (chat can't import Lists).
  {
    id: 'lists.seal-now',
    label: 'lists.open',
    group: 'lists',
    when: () => false,
    run: async (ctx) => {
      const ref = ctx.selection[0];
      if (ref?.kind !== 'lists.list' || !ref.id) return;
      const { moveList } = await import('./e2ee/migrate');
      await moveList(ref.id);
    },
  },
  // Never shown: chat runs it for a list it just made in an end-to-end chat, before linking it, so the card
  // goes in sealed with the list's title (as ChatShare's does) and the link posts no second card.
  // Selection: the list (with its title) and the chat.
  {
    id: 'lists.chat-card',
    label: 'lists.open',
    group: 'lists',
    when: () => false,
    run: async (ctx) => {
      const list = ctx.selection.find((ref) => ref.kind === 'lists.list');
      const chat = ctx.selection.find((ref) => ref.kind === 'chat.conversation');
      if (!list?.id || !chat?.id) return;
      const { postChatCard } = await import('./e2ee/chat');
      await postChatCard(chat.id, list.id, list.title ?? '');
    },
  },
];

export default actions;
