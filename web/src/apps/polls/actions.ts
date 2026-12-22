// Command-bar entries and shortcuts for Polls.
import type { ActionContext, ActionDef } from '@contracts/actions';
import { navigate } from '@shell';

const here = (ctx: ActionContext) => ctx.section === 'polls';

const actions: readonly ActionDef[] = [
  // The screen opens the new-poll dialog for ?new=1 (and drops it from the address).
  { id: 'polls.new', label: 'polls.new.title', icon: 'plus', shortcut: 'c', group: 'polls', when: here, run: () => Promise.resolve(navigate('/polls?new=1')) },
  { id: 'polls.open', label: 'polls.open', icon: 'vote', group: 'polls', when: () => true, run: () => Promise.resolve(navigate('/polls')) },
  // Never shown: chat runs it right after linking a poll it made in an
  // end-to-end chat, so the poll is sealed now (chat can't import Polls).
  {
    id: 'polls.seal-now',
    label: 'polls.open',
    group: 'polls',
    when: () => false,
    run: async (ctx) => {
      const ref = ctx.selection[0];
      if (ref?.kind !== 'polls.poll' || !ref.id) return;
      const { movePoll } = await import('./e2ee/migrate');
      await movePoll(ref.id);
    },
  },
  // Never shown: chat runs it for a poll it just made in an end-to-end chat, before linking it, so the card
  // goes in sealed with the poll's question (as ChatShare's does) and the link posts no second card.
  // Selection: the poll (with its question as title) and the chat.
  {
    id: 'polls.chat-card',
    label: 'polls.open',
    group: 'polls',
    when: () => false,
    run: async (ctx) => {
      const poll = ctx.selection.find((ref) => ref.kind === 'polls.poll');
      const chat = ctx.selection.find((ref) => ref.kind === 'chat.conversation');
      if (!poll?.id || !chat?.id) return;
      const { postChatCard } = await import('./e2ee/chat');
      await postChatCard(chat.id, poll.id, poll.title ?? '');
    },
  },
  // Never shown: a chat card's "Vote" (the Planner) runs it to vote without leaving the chat.
  // Selection: the poll.
  {
    id: 'polls.vote',
    label: 'polls.vote.title',
    group: 'polls',
    when: () => false,
    run: async (ctx) => {
      const poll = ctx.selection.find((ref) => ref.kind === 'polls.poll');
      if (!poll?.id) return;
      const { openVote } = await import('./ui/VoteDialog');
      await openVote(poll.id);
    },
  },
];

export default actions;
