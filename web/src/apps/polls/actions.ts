// Command-bar entries and shortcuts for Polls.
import type { ActionContext, ActionDef } from '@contracts/actions';
import { navigate } from '@shell';

const here = (ctx: ActionContext) => ctx.section === 'polls';

const actions: readonly ActionDef[] = [
  // The screen opens the new-poll dialog for ?new=1 (and drops it from the address).
  { id: 'polls.new', label: 'polls.new.title', icon: 'plus', shortcut: 'c', group: 'polls', when: here, run: () => Promise.resolve(navigate('/polls?new=1')) },
  { id: 'polls.open', label: 'polls.open', icon: 'vote', group: 'polls', when: () => true, run: () => Promise.resolve(navigate('/polls')) },
];

export default actions;
