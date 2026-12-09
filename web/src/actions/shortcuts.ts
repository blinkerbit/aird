// One key listener for the whole app: finds the action whose shortcut was
// pressed (and that applies now) and runs it. Two-key sequences ('g i') wait
// briefly for the second key.
import type { ActionContext } from '@contracts/actions';
import { firesWhileTyping, isApple, isTyping, parseShortcut, strokeMatches } from './keys';
import type { Sequence } from './keys';

/** How long the first key of a sequence waits for the second. */
const SEQUENCE_MS = 1500;

export interface Binding {
  readonly shortcut: string | readonly string[] | undefined;
  /** Whether it applies now. */
  readonly when?: () => boolean;
  readonly run: () => void;
}

export interface ShortcutOptions {
  /** Bindings in priority order (the shell's own first, then actions). */
  readonly bindings: () => readonly Binding[];
  readonly now?: () => number;
}

interface Candidate {
  readonly binding: Binding;
  readonly sequence: Sequence;
}

export interface ShortcutListener {
  /** Feed a key press; true when it was used. */
  handle(event: KeyboardEvent): boolean;
  /** Whether the first key of a sequence is waiting for the second. */
  readonly waiting: boolean;
}

export function createShortcuts(options: ShortcutOptions): ShortcutListener {
  const now = options.now ?? Date.now;
  let pending: { candidates: readonly Candidate[]; until: number } | null = null;
  const apple = isApple();

  const step = (candidates: readonly Candidate[], at: number, event: KeyboardEvent, typing: boolean) =>
    candidates.filter(({ sequence }) => {
      const stroke = sequence[at];
      return stroke !== undefined && (!typing || firesWhileTyping(stroke)) && strokeMatches(stroke, event, apple);
    });

  return {
    get waiting() {
      return pending !== null && pending.until > now();
    },
    handle(event) {
      if (event.defaultPrevented || event.isComposing || ['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return false;
      const typing = isTyping(event);
      let at = 0;
      let pool: Candidate[];
      if (pending && pending.until > now()) {
        // The second key of a sequence: only sequences that began with the first.
        at = 1;
        pool = [...pending.candidates];
      } else {
        pool = options.bindings().flatMap((binding) => (binding.when?.() ?? true ? parseShortcut(binding.shortcut).map((sequence) => ({ binding, sequence })) : []));
      }
      pending = null;
      const matched = step(pool, at, event, typing);
      const done = matched.find(({ sequence }) => sequence.length === at + 1);
      if (done) {
        event.preventDefault();
        done.binding.run();
        return true;
      }
      const longer = matched.filter(({ sequence }) => sequence.length > at + 1);
      if (longer.length) {
        event.preventDefault();
        pending = { candidates: longer, until: now() + SEQUENCE_MS };
        return true;
      }
      return false;
    },
  };
}

export function actionBindings(actions: readonly { shortcut?: string | readonly string[]; run: () => void; when?: () => boolean }[]): Binding[] {
  return actions.map((action) => ({ shortcut: action.shortcut, run: action.run, ...(action.when ? { when: action.when } : {}) }));
}

export type { ActionContext };
