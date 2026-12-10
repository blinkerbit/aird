// Command-bar entries and shortcuts for Tags.
import type { ActionContext, ActionDef } from '@contracts/actions';
import { navigate } from '@shell';

const here = (ctx: ActionContext) => ctx.section === 'tags';

const actions: readonly ActionDef[] = [
  // The screen opens the new-tag dialog for ?new=1 (and drops it from the address).
  { id: 'tags.new', label: 'tags.new', icon: 'plus', shortcut: 'c', group: 'tags', when: here, run: () => Promise.resolve(navigate('/tags?new=1')) },
  { id: 'tags.open', label: 'tags.open', icon: 'tag', group: 'tags', when: () => true, run: () => Promise.resolve(navigate('/tags')) },
];

export default actions;
