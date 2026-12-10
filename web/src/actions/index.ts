// Actions, defined once in a section's manifest and used everywhere: buttons,
// menus, keyboard shortcuts, swipes, bulk bars, the command bar and rules.
//
//   const archive = useAction('mail.archive');           // null when it doesn't apply
//   <Button busy={archive.running} onClick={archive.run}>{archive.label}</Button>
//   const bulk = useActions({ bulk: true });             // for the selection bar
//   setSelection([{ kind: 'mail.thread', id }]);          // what the section has selected
//   runActionById('share.create', { ...actionContext.value, selection: refs }); // another section's
import type { ActionContext, ActionDef } from '@contracts/actions';
import { t } from '@lib/i18n';
import { actionContext, actionsFor, getAction } from './registry';
import type { ActionFilter } from './registry';
import { runAction, runningActions } from './run';
import { shortcutLabels } from './keys';

export {
  actionContext,
  actionsFor,
  ensureAction,
  getAction,
  listActions,
  loadSectionActions,
  registerActions,
  setLocation,
  setSectionLookup,
  setSelection,
} from './registry';
export type { ActionFilter, SectionLookup } from './registry';
export { runAction, runActionById, runningActions } from './run';
export { isApple, isTyping, parseShortcut, shortcutLabels, strokeMatches } from './keys';
export type { Sequence, Stroke } from './keys';
export { actionBindings, createShortcuts } from './shortcuts';
export type { Binding, ShortcutListener, ShortcutOptions } from './shortcuts';

export interface BoundAction {
  readonly def: ActionDef;
  /** Translated label. */
  readonly label: string;
  /** Key labels to show, e.g. ['⌘', 'K'] or ['G', 'I']. */
  readonly keys: readonly string[];
  readonly running: boolean;
  run(): Promise<boolean>;
}

function bind(def: ActionDef, ctx: ActionContext): BoundAction {
  return {
    def,
    label: t(def.label),
    keys: shortcutLabels(def.shortcut),
    running: runningActions.value.has(def.id),
    run: () => runAction(def, ctx),
  };
}

/** Actions that apply now (re-renders when the context, the actions or their running state change). */
export function useActions(filter: ActionFilter = {}): BoundAction[] {
  const ctx = actionContext.value;
  return actionsFor(ctx, filter).map((def) => bind(def, ctx));
}

/** One action, or null when it isn't known or doesn't apply now. */
export function useAction(id: string): BoundAction | null {
  const ctx = actionContext.value;
  const def = getAction(id);
  return def && actionsFor(ctx).includes(def) ? bind(def, ctx) : null;
}
