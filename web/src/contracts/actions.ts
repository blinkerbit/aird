// An action is defined once and becomes every way to do it: toolbar button,
// menu item, keyboard shortcut, swipe, command-bar entry, bulk action, and
// (where Stalwart can do it) a rule action.
import type { IconName, MessageKey } from './ui';
import type { EntityRef } from './wire.generated';

/** What the action is about to act on. */
export interface ActionContext {
  /** Selected items, or the single item the menu was opened on. */
  readonly selection: readonly EntityRef[];
  /** Section the person is in. */
  readonly section: string;
  /** Current route path, for actions that depend on the view (e.g. "in Trash"). */
  readonly route: string;
}

export interface ActionResult {
  /** Reverses the action; the shell shows Undo while it is offered. */
  undo?: () => Promise<void>;
  /** Already translated confirmation, for example "Archived 3 conversations". */
  message?: string;
}

export interface ActionDef {
  /** '<section>.<verb>', for example 'mail.archive'. Unique across the app. */
  id: `${string}.${string}`;
  label: MessageKey;
  icon?: IconName;
  /** Key or chord: 'e', 'shift+3', 'g i', 'mod+enter'. */
  shortcut?: string | readonly string[];
  /** Menu and command-bar grouping. */
  group?: string;
  /** Whether the action applies (and so shows) for this context. */
  when: (ctx: ActionContext) => boolean;
  run: (ctx: ActionContext) => Promise<ActionResult | void>;
  /** Destructive: red styling, and a confirmation if `confirm` is set. */
  danger?: boolean;
  confirm?: MessageKey;
  /** Can run on many selected items at once. */
  bulk?: boolean;
  /** May be chosen for a swipe. */
  swipe?: boolean;
  /** The Stalwart rule action it corresponds to, when there is one. */
  rule?: string;
}
