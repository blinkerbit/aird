// Command-bar entries for Search.
import type { ActionDef } from '@contracts/actions';
import { navigate } from '@shell';

const actions: readonly ActionDef[] = [
  { id: 'search.open', label: 'search.open', icon: 'search', group: 'search', when: () => true, run: () => Promise.resolve(navigate('/search')) },
];

export default actions;
