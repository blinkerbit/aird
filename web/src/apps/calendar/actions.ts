// Keyboard shortcuts and command-bar entries for the calendar.
import type { ActionContext, ActionDef } from '@contracts/actions';
import { screen } from './bridge';
import type { ScreenVerbs } from './bridge';
import { VIEW_KEYS, VIEWS } from './range';

const here = (ctx: ActionContext) => ctx.section === 'calendar' && screen.value !== null;

function act(run: (verbs: ScreenVerbs) => unknown): () => Promise<void> {
  return async () => {
    const verbs = screen.value;
    if (verbs) await run(verbs);
  };
}

const actions: readonly ActionDef[] = [
  { id: 'calendar.new', label: 'calendar.newEvent', icon: 'plus', shortcut: 'c', group: 'calendar', when: here, run: act((verbs) => verbs.newEvent()) },
  { id: 'calendar.today', label: 'calendar.toolbar.today', icon: 'calendar', shortcut: 't', group: 'calendar', when: here, run: act((verbs) => verbs.today()) },
  { id: 'calendar.previous', label: 'calendar.toolbar.previous', icon: 'chevron-left', shortcut: ['k', 'p'], group: 'calendar', when: here, run: act((verbs) => verbs.step(-1)) },
  { id: 'calendar.next', label: 'calendar.toolbar.next', icon: 'chevron-right', shortcut: ['j', 'n'], group: 'calendar', when: here, run: act((verbs) => verbs.step(1)) },
  { id: 'calendar.refresh', label: 'calendar.toolbar.refresh', icon: 'refresh', group: 'calendar', when: here, run: act((verbs) => verbs.refresh()) },
  { id: 'calendar.print', label: 'calendar.toolbar.print', icon: 'printer', group: 'calendar', when: here, run: act((verbs) => verbs.print()) },
  ...VIEWS.map(
    (view): ActionDef => ({
      id: `calendar.view-${view}`,
      label: `calendar.view.${view}`,
      icon: 'calendar-days',
      shortcut: VIEW_KEYS[view],
      group: 'calendar',
      when: here,
      run: act((verbs) => verbs.view(view)),
    }),
  ),
];

export default actions;
