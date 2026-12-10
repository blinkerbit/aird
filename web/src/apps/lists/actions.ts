// Command-bar entries and shortcuts for Lists.
import type { ActionContext, ActionDef } from '@contracts/actions';
import { navigate } from '@shell';

const here = (ctx: ActionContext) => ctx.section === 'lists';

const actions: readonly ActionDef[] = [
  // The screen opens the new-list dialog for ?new=1 (and drops it from the address).
  { id: 'lists.new', label: 'lists.new.title', icon: 'plus', shortcut: 'c', group: 'lists', when: here, run: () => Promise.resolve(navigate('/lists?new=1')) },
  { id: 'lists.open', label: 'lists.open', icon: 'list-checks', group: 'lists', when: () => true, run: () => Promise.resolve(navigate('/lists')) },
];

export default actions;
